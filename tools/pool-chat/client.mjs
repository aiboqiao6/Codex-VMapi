import { randomUUID } from 'node:crypto'
import { ConversationStore, MAX_BYTES, fault } from './store.mjs'

export const EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
export function normalizeEndpoint(baseUrl) {
  let url
  try { url = new URL(baseUrl) } catch { throw fault('invalid_config', 'A valid gateway base URL is required.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw fault('invalid_config', 'Gateway URL must use HTTP(S), without credentials, query or fragment.')
  let pathname = url.pathname.replace(/\/+$/, '')
  if (!pathname.endsWith('/responses')) pathname += pathname.endsWith('/v1') ? '/responses' : '/v1/responses'
  url.pathname = pathname
  return url.href
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value) }
function safeCode(value, apiKey, fallback) {
  return typeof value === 'string' && value !== apiKey && !value.includes(apiKey) && /^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : fallback
}
function checkResponse(response) {
  if (!object(response) || response.status !== 'completed' || !Array.isArray(response.output)) throw fault('incomplete_response', 'Gateway did not return a complete response. Inspect history before explicit recovery.')
  return response
}
async function readBounded(body, handle) {
  let bytes = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = body?.getReader()
  if (!reader) throw fault('incomplete_response', 'Gateway returned an empty response.')
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) { await handle(decoder.decode()); break }
      bytes += part.value.byteLength
      if (bytes > MAX_BYTES) throw fault('response_limit', 'Gateway response exceeds the 32 MiB limit. Inspect history before recovery.')
      if (await handle(decoder.decode(part.value, { stream: true })) === false) break
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}
async function decodeResponse(res, apiKey, onEvent) {
  if (!res.ok) {
    let text = ''
    await readBounded(res.body, part => { text += part })
    let error
    try { error = JSON.parse(text).error } catch { /* Use a safe HTTP error below. */ }
    throw fault(safeCode(error?.code, apiKey, 'http_error'), `Gateway rejected the request (HTTP ${res.status}).`, { status: res.status, definitive: true })
  }
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    let text = ''
    await readBounded(res.body, part => { text += part })
    let response
    try { response = JSON.parse(text) } catch { throw fault('invalid_response', 'Gateway returned invalid JSON.') }
    return checkResponse(response)
  }
  if (!(res.headers.get('content-type') || '').includes('text/event-stream')) throw fault('invalid_response', 'Gateway must return a Responses JSON object or an SSE stream.')
  let buffer = '', data = [], response
  const dispatch = async () => {
    if (!data.length) return
    const payload = data.join('\n'); data = []
    if (payload === '[DONE]') return
    let event
    try { event = JSON.parse(payload) } catch { throw fault('invalid_response', 'Gateway sent invalid SSE JSON.') }
    if (!object(event)) throw fault('invalid_response', 'Gateway sent an invalid SSE event.')
    if (event.type === 'error' || ['response.failed', 'response.incomplete', 'response.cancelled'].includes(event.type)) {
      throw fault(safeCode(event.error?.code || event.response?.error?.code || event.code, apiKey, 'response_failed'), 'Gateway reported an unsuccessful response.', { definitive: true })
    }
    if (['response.completed', 'response.done'].includes(event.type)) response = checkResponse(event.response)
    if (onEvent) await onEvent(event)
  }
  const consume = async (part, end = false) => {
    buffer += part
    let match
    while ((match = /\r\n|\r(?!$)|\n/.exec(buffer))) {
      const line = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      if (line === '') await dispatch()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      if (response) return false
    }
    if (end) {
      if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, '').replace(/\r$/, ''))
      buffer = ''; await dispatch()
    }
  }
  await readBounded(res.body, part => consume(part))
  if (!response) await consume('', true)
  if (!response) throw fault('incomplete_response', 'Stream ended without response.completed. Partial output was not committed; inspect history before recovery.')
  return response
}

/** A sequential, durable conversation client. No automatic network retries or tool execution. */
export class PoolChatClient {
  constructor({ home, baseUrl, apiKey, timeoutMs = 300000 } = {}) {
    this.endpoint = normalizeEndpoint(baseUrl)
    if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 16384 || /[^\x21-\x7e]/.test(apiKey)) throw fault('invalid_config', 'Configure a nonempty header-safe API key using stdin or POOL_CHAT_API_KEY.')
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) throw fault('invalid_config', 'timeout_ms must be an integer between 1 and 3600000.')
    this.apiKey = apiKey
    this.timeoutMs = timeoutMs
    this.store = new ConversationStore(home, this.endpoint, apiKey)
  }
  async history(id) { return this.store.read(id) }
  async list() { return this.store.list() }
  /** Explicitly acknowledge an uncertain request; only the pending marker is discarded. */
  async recover(id) {
    const unlock = this.store.lock(id)
    try {
      const state = this.store.read(id)
      const discarded = state.pending
      state.pending = null
      this.store.write(id, state)
      return { ok: true, conversation_id: id, discarded_pending: !!discarded, turns: state.turns.length }
    } finally { unlock() }
  }
  async send({ model, effort, content, conversationId, onEvent, signal } = {}) {
    if (typeof model !== 'string' || !model.trim() || model.length > 256 || /[\x00-\x1f]/.test(model)) throw fault('invalid_input', 'model must be a nonempty model ID of at most 256 characters.')
    if (!EFFORTS.includes(effort)) throw fault('invalid_input', 'effort must be one of: ' + EFFORTS.join(', '))
    if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 4 * 1024 * 1024) throw fault('invalid_input', 'content must be nonempty text of at most 4 MiB.')
    if (onEvent !== undefined && typeof onEvent !== 'function') throw fault('invalid_input', 'onEvent must be a function.')
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw fault('invalid_input', 'signal must be an AbortSignal.')
    const unlock = this.store.lock(conversationId)
    let timer
    try {
      const state = this.store.read(conversationId)
      if (state.pending) throw fault('pending_turn', 'A previous request has an uncertain outcome. Read history, then explicitly recover before sending again.')
      const input = [{ role: 'user', content: [{ type: 'input_text', text: content }] }]
      const body = JSON.stringify({ model, reasoning: { effort }, stream: true, store: false, include: ['reasoning.encrypted_content'], input: [...state.turns.flatMap(turn => [...turn.input, ...turn.output]), ...input] })
      if (Buffer.byteLength(body) > MAX_BYTES) throw fault('context_limit', 'Conversation exceeds the 32 MiB request limit. Use a new conversation ID.')
      signal?.throwIfAborted()
      const requestId = randomUUID()
      state.pending = { request_id: requestId, started_at: new Date().toISOString(), model, effort, input }
      this.store.write(conversationId, state)
      const timeout = new AbortController()
      timer = setTimeout(() => timeout.abort(), this.timeoutMs)
      const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
      let response
      try {
        const res = await fetch(this.endpoint, { method: 'POST', redirect: 'error', signal: combined, headers: { authorization: 'Bearer ' + this.apiKey, 'content-type': 'application/json', accept: 'text/event-stream', 'session-id': this.store.sessionId(conversationId), 'x-client-request-id': requestId }, body })
        response = await decodeResponse(res, this.apiKey, onEvent)
      } catch (error) {
        if (error.definitive) { state.pending = null; this.store.write(conversationId, state) }
        if (timeout.signal.aborted) throw fault('request_timeout', 'Request timed out. Its outcome is uncertain; inspect history before recovery.')
        if (signal?.aborted) throw fault('request_cancelled', 'Request cancelled. Its outcome is uncertain; inspect history before recovery.')
        if (error.code && error.message && typeof error.code === 'string' && !error.code.startsWith('ERR_')) throw error
        throw fault('network_error', 'Gateway connection failed or stream was interrupted. No retry was made; inspect history before recovery.')
      }
      clearTimeout(timer)
      const turn = { model, effort, input, output: response.output, response_id: response.id || null, usage: response.usage || null, created_at: new Date().toISOString() }
      state.turns.push(turn); state.pending = null; state.updated_at = turn.created_at
      this.store.write(conversationId, state)
      const text = response.output.filter(item => item?.type === 'message').flatMap(item => item.content || []).map(item => item.type === 'output_text' ? item.text || '' : item.type === 'refusal' ? item.refusal || '' : '').join('')
      return { ok: true, conversation_id: conversationId, turn: state.turns.length, model, effort, text, response_id: turn.response_id, usage: turn.usage, output: response.output }
    } finally { clearTimeout(timer); unlock() }
  }
}
