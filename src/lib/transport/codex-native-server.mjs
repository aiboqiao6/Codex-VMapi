import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CodexAppServerHost } from './codex-app-server-host.mjs'
import { filterAppServerRequest } from './codex-app-server-contract.mjs'

const accountOperations = new Set([
  'quota_read',
  'credits_consume',
  'auth_refresh',
  'models_read',
])
export const nativeConfigHash = (config) =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        config.native_binary,
        config.native_home,
        config.proxy_url,
        config.internal_token,
        config.max_request_bytes,
      ]),
    )
    .digest('hex')

function probeSocket(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath)
    const done = (state) => { socket.destroy(); resolve(state) }
    socket.once('connect', () => done('listening'))
    socket.once('error', (error) => done(error.code))
    socket.setTimeout(500, () => done('timeout'))
  })
}

/** Docker restart may leave a dead Unix socket. Never unlink another running adapter's socket. */
export async function prepareNativeSocket(socketPath, { probe = probeSocket } = {}) {
  let before
  try { before = fs.lstatSync(socketPath) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (!before.isSocket()) throw new Error('Native IPC path is not a socket')
  const state = await probe(socketPath)
  if (state === 'ENOENT') return
  if (state !== 'ECONNREFUSED') throw new Error('Native IPC is already listening or cannot be safely replaced')
  const after = fs.lstatSync(socketPath)
  if (before.ino !== after.ino || before.dev !== after.dev) throw new Error('Native IPC socket changed during startup')
  fs.unlinkSync(socketPath)
}

/** Publish only data already emitted by the official client. */
export function publishNativeAccountSnapshot(socketPath, snapshot) {
  const file = path.join(path.dirname(socketPath), 'codex-client-quota.json')
  const temporary = file + '.' + crypto.randomUUID()
  try {
    if (!snapshot) {
      fs.rmSync(file, { force: true })
      return
    }
    fs.writeFileSync(temporary, JSON.stringify(snapshot), { mode: 0o600, flag: 'wx' })
    fs.renameSync(temporary, file)
  } catch (error) {
    console.warn('[codex-native] client snapshot write failed', { code: error.code || error.name })
    try { fs.rmSync(temporary, { force: true }) } catch {}
  }
}

/** The adapter owns local IPC only. OpenAI network/auth/account operations live in Codex. */
export async function serveNativeCodex(config, { client = null } = {}) {
  if (!config?.socket_path || !config.internal_token || !config.native_home || !config.native_binary)
    throw new TypeError('native config is incomplete')
  if (config.proxy_required && !config.proxy_url) throw new Error('native proxy is required')
  if (!fs.existsSync(`${config.native_home}/auth.json`))
    throw new Error('native credentials must be imported before startup')
  await prepareNativeSocket(config.socket_path)
  const host =
    client ||
    new CodexAppServerHost({
      binary: config.native_binary,
      home: config.native_home,
      cwd: config.workspace || '/home/kincli/workspace',
      proxy: config.proxy_url,
      publishAccountSnapshot: (snapshot) => publishNativeAccountSnapshot(config.socket_path, snapshot),
    })
  await host.start()
  const server = http.createServer(async (req, res) => {
    const presented = Buffer.from(String(req.headers['x-kin-internal-token'] || ''))
    const expected = Buffer.from(config.internal_token)
    if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'internal_auth_failed' } }))
      return
    }
    const json = (status, body) => {
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && req.url === '/internal/health')
      return json(host.dead ? 503 : 200, {
        ok: !host.dead,
        backend: 'official_native',
        client: host.identity || null,
        native_config_hash: nativeConfigHash(config),
        inflight: host.activeCount,
      })
    if (req.method !== 'POST' || !['/internal/v1/codex/responses', '/internal/v1/codex/account'].includes(req.url))
      return json(404, { error: { code: 'not_found' } })
    const ac = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) ac.abort()
    })
    let streaming = false
    let sawTerminal = false
    const upstreamHeaders = {}
    let diagnostics = false
    const startStream = () => {
      if (streaming) return
      res.writeHead(200, { ...upstreamHeaders, ...(diagnostics ? { trailer: 'X-Kin-Cache' } : {}), 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      streaming = true
    }
    const accountRequest = req.url === '/internal/v1/codex/account'
    let operation = accountRequest ? 'account' : 'responses'
    try {
      let size = 0
      const chunks = []
      for await (const chunk of req) {
        size += chunk.length
        if (accountRequest && size > (config.max_request_bytes || 32 * 1024 * 1024))
          return json(413, { error: { code: 'request_too_large' } })
        chunks.push(chunk)
      }
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return json(400, { error: { code: 'invalid_json' } })
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: { code: 'invalid_request' } })
      if (accountRequest) {
        if (!accountOperations.has(body.operation)) return json(400, { error: { code: 'invalid_account_operation' } })
        operation = body.operation
        const result = await host.request(body, { signal: ac.signal })
        return json(200, { ok: true, data: result })
      }
      if (!body?.body || typeof body.body !== 'object' || Array.isArray(body.body))
        return json(400, { error: { code: 'invalid_request' } })
      // Identity metadata stays official; controls with no supported RPC mapping are discarded.
      diagnostics = body.options?.cache_diagnostics === true
      const requestBody = filterAppServerRequest(body.body)
      const result = await host.request(
        {
          operation: 'responses',
          body: requestBody,
          gateway_instructions: typeof body.options?.system_prompt === 'string' ? body.options.system_prompt.slice(0, 64000) : '',
          thread_id: body.session?.session_id || null,
          caller_scope: body.session?.caller_scope || 'internal',
          resident_scheduled: body.session?.resident_scheduled === true,
          input_format: body.session?.input_format || 'openai.responses',
          turn_id: body.headers?.['x-codex-turn-id'] || body.request_id || null,
        },
        {
          signal: ac.signal,
          onReplayProgress: () => {
            if (ac.signal.aborted) return
            // Keep the internal first-byte timer from interrupting multi-stage compaction.
            // A comment does not commit a downstream Responses event.
            startStream()
            res.write(': compacting replay history\n\n')
          },
          onEvent: async (event) => {
            if (ac.signal.aborted) return
            if (event?.type === 'response_headers') {
              if (!streaming && event.headers && typeof event.headers === 'object')
                for (const [name, value] of Object.entries(event.headers)) {
                  const key = name.toLowerCase()
                  if (/^x-codex-[a-z0-9-]+$/.test(key) || ['x-request-id', 'openai-model', 'retry-after'].includes(key))
                    if (typeof value === 'string' && !/[\r\n]/.test(value)) upstreamHeaders[key] = value
                }
              return
            }
            startStream()
            if (event?.type === 'response.completed') sawTerminal = true
            const data = `data: ${JSON.stringify(event)}\n\n`
            if (!res.write(data))
              await new Promise((resolve, reject) => {
                const done = () => {
                  cleanup()
                  resolve()
                }
                const gone = () => {
                  cleanup()
                  reject(new Error('native caller closed'))
                }
                const cleanup = () => {
                  res.off('drain', done)
                  res.off('close', gone)
                }
                res.once('drain', done)
                res.once('close', gone)
              })
          },
        },
      )
      if (streaming) {
        if (sawTerminal && diagnostics && result?.cache)
          res.addTrailers({ 'X-Kin-Cache': JSON.stringify(result.cache) })
        if (!sawTerminal)
          res.write(
            `data: ${JSON.stringify({ type: 'error', error: { code: 'native_incomplete', message: 'Native stream did not complete' } })}\n\n`,
          )
        res.end()
      } else json(200, { ok: true, data: result })
    } catch (error) {
      if (ac.signal.aborted) {
        res.destroy()
        return
      }
      const failure = {
        error: {
          code: error.code || 'native_request_failed',
          ...(error.code === 'context_length_exceeded' ? { type: 'invalid_request_error' } : {}),
          message: error.message || 'Official Codex client request failed',
          status: Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 502,
          failure_kind: error.failure_kind,
          refresh_reason: error.refresh_reason,
          upstream_status: error.upstream_status,
          param: error.param,
          rpc_method: error.rpcMethod, rpc_error_kind: error.rpcFailureKind,
        },
      }
      console.warn('[codex-native] operation failed', JSON.stringify({
        vm_id: config.vm_id, operation, code: error.code || 'native_request_failed',
        status: error.status || 502, failure_kind: error.failure_kind,
        refresh_reason: error.refresh_reason, upstream_status: error.upstream_status,
        rpc_method: error.rpcMethod, rpc_error_kind: error.rpcFailureKind,
      }))
      if (streaming) {
        res.write(`data: ${JSON.stringify({ type: 'error', ...failure })}\n\n`)
        res.end()
      } else json(error.status || 502, failure)
    }
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.socket_path, resolve)
    })
  } catch (error) { host.stop(); throw error }
  fs.chmodSync(config.socket_path, 0o600)
  return {
    server,
    host,
    close: async () => {
      server.close()
      host.stop()
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  const runtime = await serveNativeCodex(config)
  if (runtime.host.dead) process.exit(1)
  let stopping = false
  runtime.host.rpc.on('failure', (error) => {
    if (stopping) return
    console.error('[codex-native] official client exited', { vm_id: config.vm_id, code: error.code })
    process.exit(1)
  })
  process.once('SIGTERM', () => {
    stopping = true
    void runtime.close().finally(() => process.exit(0))
  })
  process.once('SIGINT', () => {
    stopping = true
    void runtime.close().finally(() => process.exit(0))
  })
}
