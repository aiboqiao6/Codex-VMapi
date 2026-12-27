import { hasCredentialPresence, hasAccessPresence, hasRefreshPresence } from '../oauth/oauth-credentials.mjs'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isCrsMock, writeCrsTrace, mockCrsPayload, emitMockSse } from './crs-mock.mjs'
import {
  clientCancelledResult,
  isClientCancelledResult,
  isWrapConnectionError,
} from '../core/errors.mjs'

const MAX_BODY = 64 * 1024 * 1024
export function workerPaths(exec = {}) {
  const slotRoot = exec.homeDir ? path.dirname(exec.homeDir) : null
  const runDir = exec.vm?.runtime?.worker_run_dir || (slotRoot ? path.join(slotRoot, 'run') : null)
  return {
    runDir,
    socketPath: exec.vm?.runtime?.worker_socket || (runDir ? path.join(runDir, 'worker.sock') : null),
    tokenPath: exec.vm?.runtime?.worker_token_file || (runDir ? path.join(runDir, 'internal.token') : null),
  }
}

function readInternalToken(exec) {
  const { tokenPath } = workerPaths(exec)
  if (!tokenPath) return ''
  try {
    return fs.readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return ''
  }
}

function workerRequest(
  exec,
  { method = 'GET', requestPath, body = null, signal, timeoutMs = 180000, timeoutMode = 'overall', headers = {} } = {},
) {
  return new Promise((resolve, reject) => {
    const { socketPath } = workerPaths(exec)
    if (!socketPath) {
      reject(Object.assign(new Error('slot worker socket is not configured'), { code: 'worker_socket_missing' }))
      return
    }
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    const internalToken = readInternalToken(exec)
    const requestHeaders = { ...headers }
    if (payload) {
      requestHeaders['content-type'] = 'application/json'
      requestHeaders['content-length'] = String(payload.length)
    }
    if (internalToken) {
      // Rust/Codex kernels use the namespaced header; retain the legacy worker header.
      requestHeaders['x-kin-internal-token'] = internalToken
      requestHeaders['x-internal-token'] = internalToken
    }
    let timer = null
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    const arm = (ms, message) => {
      clearTimer()
      const wait = Math.max(1, Number(ms) || 0)
      timer = setTimeout(() => {
        req.destroy(Object.assign(new Error(message), { code: 'worker_timeout' }))
      }, wait)
      timer.unref?.()
    }
    const req = http.request(
      {
        socketPath,
        path: requestPath,
        method,
        headers: requestHeaders,
        signal,
      },
      (res) => {
        if (timeoutMode === 'first-byte') clearTimer()
        resolve(res)
      },
    )
    arm(timeoutMs, `slot worker timeout after ${timeoutMs}ms`)
    req.once('close', clearTimer)
    req.once('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/**
 * Client went away: name the hop to the kernel so it cancels that job on the
 * CLI right now. The dropped socket alone left the kernel guessing whether
 * the CLI still owned the job. Best effort: the kernel also sees the drop,
 * and an old worker without the route just answers 404.
 */
function cancelOnAbort(exec, signal, requestId) {
  if (!signal || signal.aborted) return () => {}
  const onAbort = () => {
    workerRequest(exec, {
      method: 'POST',
      requestPath: '/internal/v1/cancel',
      body: { request_id: requestId },
      timeoutMs: 3000,
    })
      .then((res) => res.resume())
      .catch((error) => {
        console.warn(`[kernel-cancel] ${exec?.vmId || 'slot'} ${requestId}: ${error?.code || error?.message || error}`)
      })
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

async function readAll(stream, limit = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += value.length
    if (size > limit) {
      stream.destroy?.()
      throw Object.assign(new Error(`worker response exceeds ${limit} bytes`), { code: 'worker_response_too_large' })
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

function parseJson(buffer) {
  try {
    return JSON.parse(String(buffer || ''))
  } catch {
    return {
      type: 'error',
      error: { type: 'worker_error', code: 'worker_invalid_json', message: String(buffer || '').slice(0, 400) },
    }
  }
}

function publicHeaders(headers = {}) {
  const result = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (value == null) continue
    const lower = String(key).toLowerCase()
    if (lower === 'x-kin-cache' || (lower === 'trailer' && /x-kin-cache/i.test(String(value)))) continue
    if (lower === 'set-cookie' || lower === 'authorization' || lower === 'x-api-key') continue
    result[lower] = Array.isArray(value) ? value.join(',') : String(value)
  }
  return result
}

/** Flatten wrap `X-Rate-Limit-Headers` JSON into Anthropic Extra keys. */
function mergeRateLimitHeaders(headers = {}) {
  const out = { ...headers }
  const packed = headers['x-rate-limit-headers']
  if (!packed) return out
  try {
    const parsed = typeof packed === 'string' ? JSON.parse(packed) : packed
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
    for (const [key, value] of Object.entries(parsed)) {
      if (value == null || value === '') continue
      const lower = String(key).toLowerCase()
      if (lower.startsWith('x-codex-') || lower === 'retry-after' || lower === 'request-id') {
        out[lower] = String(value)
      }
    }
  } catch {}
  return out
}

/** Parse the X-Usage / X-Model / X-Stop-Reason worker metadata. */
function streamMetaFromHeaders(headers = {}) {
  let usage = null
  if (headers['x-usage']) {
    try {
      usage = JSON.parse(headers['x-usage'])
    } catch {}
  }
  return {
    usage,
    model: headers['x-model'] || null,
    stopReason: headers['x-stop-reason'] || null,
  }
}

function mergeUsage(current, next) {
  if (!next || typeof next !== 'object') return current
  const out = { ...(current || {}) }
  for (const [key, value] of Object.entries(next)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = { ...(typeof out[key] === 'object' && out[key] ? out[key] : {}), ...value }
    } else {
      out[key] = value
    }
  }
  return out
}

/** First user-visible assistant output — never transport/terminal metadata alone. */
export function isDownstreamCommitEvent(event) {
  if (!event || typeof event !== 'object') return false
  const t = String(event.type || '')
  if (t === 'error' || t === 'message_start' || t === 'response_headers') return false
  if (t === 'message_stop' || t === 'response.completed' || t === 'response.done' || t === 'message_delta') return false

  if (t === 'content_block_delta') {
    const d = event.delta || {}
    return !!(d.text || d.thinking || d.partial_json || d.refusal || d.signature)
  }
  if (t === 'content_block_start') {
    const b = event.content_block || {}
    const kind = String(b.type || '')
    return (
      kind === 'text' ||
      kind === 'thinking' ||
      kind === 'redacted_thinking' ||
      kind === 'refusal' ||
      kind === 'tool_use' ||
      kind === 'server_tool_use' ||
      kind === 'mcp_tool_use' ||
      kind.endsWith('_tool_use') ||
      !!(b.text || b.thinking)
    )
  }
  return t.startsWith('response.output_')
}

/**
 * Timing starts at generated content, independently of downstream commitment.
 * A generated tool name is first output: name-only tools often never send a
 * parameter delta. Omitted thinking reports generated tokens without text.
 * Connection metadata, empty blocks, and trailers are not TTFT.
 * Codex kernel stream path only; API transport still stamps the
 * first `data:` line in api-protocol.mjs.
 */
function hasGeneratedContent(block) {
  if (!block || typeof block !== 'object') return false
  const nonempty = (value) => typeof value === 'string' && value.length > 0
  if ([block.text, block.thinking, block.refusal].some(nonempty)) return true
  if (block.type === 'redacted_thinking') return nonempty(block.data)
  return (
    (block.type === 'function_call' ||
      block.type === 'custom_tool_call' ||
      String(block.type || '').endsWith('tool_use')) &&
    (nonempty(block.name) || nonempty(block.arguments) || nonempty(block.input))
  )
}

function isFirstTokenEvent(event) {
  if (!event || typeof event !== 'object') return false
  const type = String(event.type || '')
  if (type === 'content_block_delta') {
    const delta = event.delta || {}
    return (
      [delta.text, delta.thinking, delta.partial_json, delta.refusal].some(
        (value) => typeof value === 'string' && value.length > 0,
      ) ||
      (delta.type === 'thinking_delta' && Number.isFinite(delta.estimated_tokens) && delta.estimated_tokens > 0)
    )
  }
  if (type === 'content_block_start') return hasGeneratedContent(event.content_block)
  if (type.startsWith('response.') && type.endsWith('.delta')) {
    return typeof event.delta === 'string' && event.delta.length > 0
  }
  if (type === 'response.content_part.added' || type === 'response.content_part.done')
    return hasGeneratedContent(event.part)
  if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    return (
      hasGeneratedContent(event.item) ||
      (Array.isArray(event.item?.content) && event.item.content.some(hasGeneratedContent))
    )
  }
  return false
}

/** Anthropic SSE: message_start.message.usage + message_delta.usage. OpenAI Responses: response.usage. */
export function usageFromSseEvent(event) {
  if (!event || typeof event !== 'object') return null
  if (event.usage && typeof event.usage === 'object') return event.usage
  if (event.response?.usage && typeof event.response.usage === 'object') return event.response.usage
  if (event.message?.usage && typeof event.message.usage === 'object') return event.message.usage
  return null
}

import { semanticStatusForStreamError } from '../protocol/stream-error-status.mjs'

export { semanticStatusForStreamError } from '../protocol/stream-error-status.mjs'

/**
 * Kernel `map_kernel` folds every provider failure into 502 `provider_error`.
 * Restore recognized permission denials and plan-limit / overload statuses.
 */
export function restoreKernelErrorStatus(result = {}, { now = Date.now() } = {}) {
  if (!result || result.ok || Number(result.status) !== 502) return result
  const body = result.body
  if (!(body?.type === 'error' || body?.error)) return result
  const status = semanticStatusForStreamError(body)
  if (status !== 403 && status !== 429 && status !== 529) return result
  return { ...result, status, terminalState: 'rejected' }
}

/**
 * Uncommitted hop that streamed a real provider error gets that status.
 * A hop that ended with no visible output stays on its 2xx status and is an
 * empty hop. Promoting it to 502 makes a healthy VM look overloaded.
 */
function unfinishedEmptyHop(result) {
  return {
    ...result,
    ok: false,
    terminalState: 'incomplete',
    body: {
      type: 'error',
      error: {
        type: 'api_error',
        code: 'empty_response',
        message: 'Upstream stream ended without visible output',
      },
    },
  }
}

export function restoreUncommittedHop(result = {}, { now = Date.now() } = {}) {
  if (!result || result.committed || result.ok || isClientCancelledResult(result)) return result
  if (Number(result.status) < 200 || Number(result.status) >= 300) return result
  const body = result.body
  if (body?.type === 'error' || body?.error) {
    const status = semanticStatusForStreamError(body)
    const message = String(body?.error?.message || body?.message || '')
    const code = String(body?.error?.code || '')
    if (code && code !== 'empty_response') {
      const retryAfter = body?.error?.retry_after
      const coded = retryAfter ? { ...(result.headers || {}), 'retry-after': String(retryAfter) } : result.headers
      return {
        ...result,
        status,
        headers: coded,
        terminalState: status === 502 ? result.terminalState || 'incomplete' : 'rejected',
        streamError: status !== 502,
      }
    }
    if (status === 502 && !/overload|usage policy/i.test(message)) {
      if (isWrapConnectionError(message)) return { ...result, ok: false, terminalState: 'incomplete' }
      return unfinishedEmptyHop(result)
    }
    const terminalState = status === 502 ? result.terminalState : 'rejected'
    return { ...result, status, terminalState, streamError: status !== 502 }
  }
  if (Array.isArray(body?.content) && body.content.length) return result
  return unfinishedEmptyHop(result)
}

function dumpSessionEnvelope(envelope) {
  const dir = process.env.KIN_SESSION_DUMP
  if (!dir) return
  try {
    fs.mkdirSync(dir, { recursive: true })
    const headers = {}
    for (const [key, value] of Object.entries(envelope.headers || {})) {
      headers[key] = /authorization|api-key|cookie|token/i.test(key) ? '***REDACTED***' : value
    }
    const rec = {
      ts: new Date().toISOString(),
      hop: 'go-worker-envelope',
      note: 'Codex Responses request. Authorization is attached by the worker from OAuth and is not in this envelope.',
      stream: envelope.stream,
      delivery_mode: envelope.delivery_mode,
      headers,
      body: envelope.body,
    }
    const name = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}-envelope.json`
    fs.writeFileSync(path.join(dir, name), JSON.stringify(rec, null, 2))
  } catch {}
}

function workerEnvelope({ body, stream, requestContext, deliveryMode } = {}) {
  const envelope = { body, stream: !!stream, headers: {}, delivery_mode: deliveryMode || 'realtime' }
  if (requestContext) envelope.request_context = requestContext
  dumpSessionEnvelope(envelope)
  return { envelope }
}

function reportEnvelope(onEnvelope, envelope) {
  if (typeof onEnvelope !== 'function') return
  try {
    onEnvelope(envelope)
  } catch {}
}

function mockScenario(exec) {
  try {
    const configured = JSON.parse(process.env.KIN_MOCK_ACCOUNT_SCENARIOS || '{}')
    return configured?.[exec?.vmId] || null
  } catch {
    return null
  }
}

export async function callGoWorker({
  requestContext = null,
  exec,
  body,
  reqHeaders = {},
  timeoutMs,
  identity = null,
  routing,
  signal,
  want1m = false,
  cacheTtl = null,
  preserveCacheBreakpoints = null,
  requestPath = '/internal/v1/codex/responses',
  envelope = null,
  cliHop = false,
  onEnvelope = null,
} = {}) {
  if (isCrsMock()) {
    const { body: outboundBody, headers } = envelope || workerEnvelope({ body }).envelope
    reportEnvelope(onEnvelope, { body: outboundBody, headers })
    writeCrsTrace({ body: outboundBody, headers, stream: false })
    const mock = mockCrsPayload({ scenario: mockScenario(exec) })
    return {
      ...mock,
      via: 'go-worker-mock',
      terminalState: mock.ok ? 'verified' : 'error',
      usage: mock.body?.usage || null,
      model: mock.body?.model || null,
      stopReason: mock.body?.stop_reason || null,
    }
  }
  const requestId = randomUUID()
  const stopCancel = cancelOnAbort(exec, signal, requestId)
  try {
    const prepared = envelope
      ? { envelope, thread: null }
      : workerEnvelope({
          body,
          reqHeaders,
          exec,
          identity,
          routing,
          stream: false,
          want1m,
          cacheTtl,
          preserveCacheBreakpoints,
          cliHop,
          requestContext,
        })
    reportEnvelope(onEnvelope, prepared.envelope)
    const response = await workerRequest(exec, {
      method: 'POST',
      requestPath,
      body: { ...prepared.envelope, request_id: requestId },
      signal,
      timeoutMs,
    })
    const data = await readAll(response, Infinity)
    const parsed = parseJson(data)
    const headers = mergeRateLimitHeaders(publicHeaders(response.headers))
    const ok = response.statusCode >= 200 && response.statusCode < 300 && parsed?.type !== 'error'
    return restoreKernelErrorStatus({
      ok,
      status: response.statusCode || 0,
      via: 'go-worker',
      body: parsed,
      headers,
      usage: parsed?.usage || null,
      model: parsed?.model || null,
      stopReason: parsed?.stop_reason || null,
      terminalState: headers['x-terminal-state'] || null,
      transportError: false,
    })
  } catch (error) {
    return {
      ok: false,
      status: 0,
      via: 'go-worker',
      body: {
        type: 'error',
        error: {
          type: 'worker_error',
          code: error.code || 'worker_transport_error',
          message: String(error.message || error).slice(0, 300),
        },
      },
      headers: {},
      terminalState: 'transport_error',
      transportError: true,
    }
  } finally {
    stopCancel()
  }
}

export async function streamGoWorker({
  requestContext = null,
  exec,
  body,
  reqHeaders = {},
  timeoutMs,
  idleTimeoutMs = 0,
  identity = null,
  routing,
  signal,
  deliveryMode = 'realtime',
  onEvent,
  onCommit,
  want1m = false,
  cacheTtl = null,
  preserveCacheBreakpoints = null,
  requestPath = '/internal/v1/codex/responses',
  envelope = null,
  cliHop = false,
  onEnvelope = null,
  onOutboundHeaders = null,
  onCacheDiagnostics = null,
  sseProtocol = 'responses',
} = {}) {
  if (isCrsMock()) {
    const { body: outboundBody, headers } = envelope || workerEnvelope({ body }).envelope
    reportEnvelope(onEnvelope, { body: outboundBody, headers })
    writeCrsTrace({ body: outboundBody, headers, stream: true })
    const scenario = mockScenario(exec)
    const mockStartedAt = Date.now()
    if (scenario === 'incomplete_stream') {
      if (deliveryMode === 'verified') {
        return {
          ok: false,
          status: 502,
          via: 'go-worker-mock-stream',
          body: { type: 'error', error: { type: 'api_error', message: 'stream closed before message_stop' } },
          headers: {},
          terminalState: 'incomplete',
          committed: false,
        }
      }
      if (typeof onCommit === 'function') onCommit()
      if (onEvent) {
        await onEvent('event: message_start')
        await onEvent('data: {"type":"message_start","message":{"content":[]}}')
        await onEvent('')
        await onEvent('event: content_block_delta')
        await onEvent('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}')
        await onEvent('')
        await onEvent('event: error')
        await onEvent('data: {"type":"error","error":{"type":"api_error","message":"stream incomplete"}}')
        await onEvent('')
      }
      return {
        ok: false,
        status: 200,
        via: 'go-worker-mock-stream',
        body: { type: 'error', error: { type: 'api_error', message: 'stream incomplete' } },
        headers: {},
        terminalState: 'incomplete',
        committed: true,
      }
    }
    const payload = mockCrsPayload({ scenario })
    if (!payload.ok) {
      return {
        ...payload,
        via: 'go-worker-mock-stream',
        terminalState: 'rejected',
        committed: false,
      }
    }
    let mockTtftMs = null
    await emitMockSse(async (line) => {
      if (line.startsWith('data:')) {
        try {
          if (mockTtftMs == null && isFirstTokenEvent(JSON.parse(line.slice(5))))
            mockTtftMs = Date.now() - mockStartedAt
        } catch {}
        if (typeof onCommit === 'function') onCommit()
      }
      if (onEvent) await onEvent(line)
    }, payload)
    return {
      ...payload,
      via: 'go-worker-mock-stream',
      terminalState: payload.ok ? 'verified' : 'error',
      committed: !!payload.ok,
      usage: payload.body?.usage || null,
      model: payload.body?.model || null,
      stopReason: payload.body?.stop_reason || null,
      ttftMs: mockTtftMs,
      firstTokenAt: mockTtftMs == null ? null : mockStartedAt + mockTtftMs,
    }
  }
  let committed = false
  // Hop-relative TTFT. firstTokenAt is epoch ms so request logs subtract ingress t0.
  const startedAt = Date.now()
  let ttftMs = null
  const requestId = randomUUID()
  const stopCancel = cancelOnAbort(exec, signal, requestId)
  try {
    const prepared = envelope
      ? { envelope, thread: null }
      : workerEnvelope({
          body,
          reqHeaders,
          exec,
          identity,
          routing,
          stream: true,
          deliveryMode,
          want1m,
          cacheTtl,
          preserveCacheBreakpoints,
          cliHop,
          requestContext,
        })
    reportEnvelope(onEnvelope, prepared.envelope)
    const response = await workerRequest(exec, {
      method: 'POST',
      requestPath,
      body: { ...prepared.envelope, request_id: requestId },
      signal,
      timeoutMs,
      timeoutMode: 'first-byte',
      headers: { te: 'trailers' },
    })
    const headers = mergeRateLimitHeaders(publicHeaders(response.headers))
    if ((response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
      const data = await readAll(response, 1024 * 1024)
      return restoreKernelErrorStatus({
        ok: false,
        status: response.statusCode || 0,
        via: 'go-worker-stream',
        body: parseJson(data),
        headers,
        committed: false,
        terminalState: headers['x-terminal-state'] || 'error',
        transportError: false,
      })
    }
    let buffer = ''
    let lastError = null
    let responsesTerminal = null
    let dataBuf = ''
    let sseUsage = null
    let sseModel = null
    let sseStop = null
    let sseRateHeaders = {}
    const pendingLines = []
    const takeSseEvent = () => {
      try {
        const event = JSON.parse(dataBuf)
        dataBuf = ''
        return event && typeof event === 'object' ? event : null
      } catch {
        return null
      }
    }
    const flushCommit = async () => {
      if (committed) return
      committed = true
      if (typeof onCommit === 'function') onCommit()
      if (onEvent) {
        for (const queued of pendingLines) await onEvent(queued)
      }
      pendingLines.length = 0
    }
    const emitLine = async (line) => {
      if (!committed) {
        pendingLines.push(line)
        return
      }
      if (onEvent) await onEvent(line)
    }
    const observeSseEvent = (event) => {
      if (!event) return event
      if (ttftMs == null && isFirstTokenEvent(event)) ttftMs = Date.now() - startedAt
      if (event.type === 'response_headers' && event.headers && typeof event.headers === 'object') {
        sseRateHeaders = { ...sseRateHeaders, ...event.headers }
      }
      if (event.type === 'error') lastError = event
      if (sseProtocol === 'responses') {
        if (['response.completed', 'response.done'].includes(event.type) && event.response?.status === 'completed')
          responsesTerminal = event.response
        if (
          ['response.failed', 'response.incomplete'].includes(event.type) ||
          (event.type === 'response.done' && event.response?.status !== 'completed')
        )
          lastError = {
            error: event.response?.error || {
              code: 'responses_incomplete_response',
              message: 'Responses stream did not complete',
            },
          }
      }
      const evUsage = usageFromSseEvent(event)
      if (evUsage) sseUsage = mergeUsage(sseUsage, evUsage)
      if (event.message?.model) sseModel = event.message.model
      const stop = event.message?.stop_reason || event.delta?.stop_reason
      if (stop) sseStop = stop
      return event
    }
    const firstByteMs = Math.max(0, Number(timeoutMs) || 0)
    const idleMs = Math.max(0, Number(idleTimeoutMs) || 0)
    let lastChunkAt = Date.now()
    let sawChunk = false
    let outboundHeadersFrame = false
    let idleTimer = null
    if (firstByteMs > 0 || idleMs > 0) {
      idleTimer = setInterval(() => {
        const limit = sawChunk ? idleMs : firstByteMs
        if (limit <= 0) return
        if (Date.now() - lastChunkAt < limit) return
        const which = sawChunk ? 'idle' : 'first-byte'
        response.destroy(
          Object.assign(new Error(`slot worker ${which} timeout after ${limit}ms`), { code: 'worker_timeout' }),
        )
      }, 1000)
      idleTimer.unref?.()
    }
    try {
      // message_stop is the protocol terminal event, but the kernel still sends
      // job_done and its trailers afterward. Keep reading until the worker
      // closes the response so a normal completion is not mistaken for cancel.
      for await (const chunk of response) {
        buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          // CLI diagnostics share the internal stream, never the caller's SSE.
          if (line.startsWith('event:')) outboundHeadersFrame = line.slice(6).trim() === 'kin_outbound_headers'
          if (outboundHeadersFrame) {
            if (line.startsWith('data:')) {
              const event = parseJson(line.slice(5).trim())
              if (
                event?.type === 'kin_outbound_headers' &&
                event.headers &&
                typeof event.headers === 'object' &&
                !Array.isArray(event.headers) &&
                typeof onOutboundHeaders === 'function'
              ) {
                try {
                  onOutboundHeaders(event.headers)
                } catch {
                  console.warn('[worker] outbound header observer failed')
                }
              }
            }
            if (line === '') outboundHeadersFrame = false
            continue
          }
          if (line) {
            sawChunk = true
            lastChunkAt = Date.now()
          }
          if (line.startsWith('data:')) {
            const piece = line.slice(5).trim()
            if (piece && piece !== '[DONE]') {
              dataBuf = dataBuf ? `${dataBuf}\n${piece}` : piece
              const event = observeSseEvent(takeSseEvent())
              if (isDownstreamCommitEvent(event)) await flushCommit()
            }
          } else if (line === '') {
            if (dataBuf) {
              const event = takeSseEvent()
              dataBuf = ''
              observeSseEvent(event)
              if (isDownstreamCommitEvent(event)) await flushCommit()
            }
          } else if (dataBuf && !line.startsWith('event:') && !line.startsWith(':')) {
            dataBuf = `${dataBuf}\n${line}`
            const event = observeSseEvent(takeSseEvent())
            if (isDownstreamCommitEvent(event)) await flushCommit()
          }
          await emitLine(line)
        }
        if (sawChunk && !outboundHeadersFrame && buffer) lastChunkAt = Date.now()
      }
      if (buffer && !outboundHeadersFrame) {
        await emitLine(buffer)
      }
      if (dataBuf) {
        const event = observeSseEvent(takeSseEvent())
        if (isDownstreamCommitEvent(event)) await flushCommit()
      }
      const diagnostics = response.trailers?.['x-kin-cache']
      if (sseProtocol === 'responses' && typeof onCacheDiagnostics === 'function' &&
          typeof diagnostics === 'string' && diagnostics.length <= 512) {
        const data = parseJson(diagnostics)
        if (typeof data?.thread === 'string' && /^[a-z_]{1,24}$/.test(data.thread) &&
            [data.replay_tokens, data.compact_tokens, data.retention_ms].every(n => Number.isSafeInteger(n) && n >= 0))
          try { onCacheDiagnostics(data) } catch { console.warn('[worker] cache observer failed') }
      }
      const trailers = mergeRateLimitHeaders(publicHeaders(response.trailers))
      const meta = streamMetaFromHeaders({ ...headers, ...trailers })
      const stopReason = meta.stopReason || sseStop || null
      const complete = !lastError && !!responsesTerminal
      if (!committed && complete) await flushCommit()
      const terminalState = complete ? 'verified' : 'incomplete'
      const rateHeaders = mergeRateLimitHeaders({ ...sseRateHeaders, ...headers, ...trailers })
      return restoreUncommittedHop({
        ok: response.statusCode === 200 && !lastError && complete,
        status:
          sseProtocol === 'responses' && !complete && response.statusCode === 200
            ? semanticStatusForStreamError(lastError)
            : response.statusCode || 0,
        via: 'go-worker-stream',

        body:
          lastError ||
          responsesTerminal ||
          { error: { code: 'responses_incomplete_response', message: 'Responses stream ended without completion' } },
        headers: rateHeaders,
        // Trailer stays authoritative, but it may carry totals only (Codex/Responses hops).
        // Merge so SSE `input_tokens_details` / cache breakdown survives instead of being short-circuited.
        usage: mergeUsage(mergeUsage(responsesTerminal?.usage || null, sseUsage), meta.usage),
        model: meta.model || sseModel || responsesTerminal?.model || null,
        stopReason,
        ttftMs,
        firstTokenAt: ttftMs == null ? null : startedAt + ttftMs,
        committed,
        terminalState,
        transportError: false,
      })
    } finally {
      if (idleTimer) clearInterval(idleTimer)
    }
  } catch (error) {
    if (signal?.aborted) {
      return clientCancelledResult({
        via: 'go-worker-stream',
        ttftMs,
        firstTokenAt: ttftMs == null ? null : startedAt + ttftMs,
        committed,
      })
    }
    return {
      ok: false,
      status: 0,
      via: 'go-worker-stream',
      body: {
        type: 'error',
        error: {
          type: 'worker_error',
          code: error.code || 'worker_transport_error',
          message: String(error.message || error).slice(0, 300),
        },
      },
      headers: {},
      ttftMs,
      firstTokenAt: ttftMs == null ? null : startedAt + ttftMs,
      committed,
      terminalState: committed ? 'incomplete' : 'transport_error',
      transportError: true,
    }
  } finally {
    stopCancel()
  }
}

export async function workerHealth(exec, { timeoutMs = 3000, signal } = {}) {
  if (isCrsMock()) {
    const codex = exec?.vm?.codex || {}
    const hasCredential = hasCredentialPresence(codex)
    return {
      ok: hasCredential,
      status: hasCredential ? 'ready' : 'degraded',
      vm_id: exec?.vmId || null,
      proxy_configured: true,
      credential: {
        has_access: hasAccessPresence(codex),
        has_refresh: hasRefreshPresence(codex),
        generation: 1,
        needs_refresh: !hasAccessPresence(codex),
      },
      source: 'go-worker-mock',
    }
  }
  try {
    const response = await workerRequest(exec, {
      requestPath: '/internal/health',
      timeoutMs,
      signal,
    })
    const body = parseJson(await readAll(response, 1024 * 1024))
    return { ok: response.statusCode === 200 && body?.ok === true, status: response.statusCode || 0, ...body }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: String(error.message || error).slice(0, 300),
      code: error.code || 'worker_unavailable',
    }
  }
}
