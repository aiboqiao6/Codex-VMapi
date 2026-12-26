import { spawn as spawnProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'

export const CODEX_BRIDGE_NAME = 'Codex-VMapi'

export const codexError = (code, message, status = 502, extra = {}) =>
  Object.assign(new Error(message), { code, status, ...extra })

function rpcFailureKind(message = '') {
  if (/dynamic tool namespace.*reserved|namespace collides with a reserved/.test(message)) return 'tool_namespace_reserved'
  if (/dynamic tool name is reserved/.test(message)) return 'tool_name_reserved'
  if (/dynamic tool input schema is not supported/.test(message)) return 'tool_schema_unsupported'
  if (/duplicate dynamic tool/.test(message)) return 'tool_name_duplicate'
  return 'official_rpc_rejected'
}

/** JSONL RPC for the unmodified official executable; it never constructs an OpenAI HTTP request. */
export class CodexAppServerRpc extends EventEmitter {
  constructor({ binary, home, cwd, proxy = '', spawn = spawnProcess,
    startupMs = 30000, rpcMs = 60000, extraEnv = {} } = {}) {
    super()
    if (![binary, home, cwd].every((value) => typeof value === 'string' && value.startsWith('/')))
      throw new TypeError('absolute official binary, home and workspace paths are required')
    this.options = { binary, home, cwd, proxy, spawn, startupMs, rpcMs, extraEnv }
    this.pending = new Map(); this.nextId = 1; this.buffer = ''; this.dead = false
    this.writeChain = Promise.resolve(); this.readChain = Promise.resolve()
  }

  start() {
    if (this.ready) return this.ready
    this.ready = this.boot()
    return this.ready
  }

  async boot() {
    const { binary, home, cwd, proxy, spawn, startupMs, extraEnv } = this.options
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(https?|all|no)_proxy$/i.test(key) && !/^(KIN_|VM2API_)/.test(key) &&
      !/^(OPENAI_|CODEX_)/.test(key)))
    Object.assign(env, extraEnv, { CODEX_HOME: home })
    if (proxy) Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '' })
    const args = ['app-server', '--listen', 'stdio://', '-c', 'cli_auth_credentials_store="file"',
      '-c', 'features.respect_system_proxy=false', '-c', 'features.system_proxy_fallback=false',
      // environments=[] prevents local execution, but 0.169 still registers
      // shell tools in code mode. They must not capture caller-owned commands.
      ...['features.shell_tool=false', 'features.apps=false', 'features.plugins=false', 'features.multi_agent=false',
        'features.multi_agent_v2=false', 'features.js_repl=false',
        'skills.bundled.enabled=false'].flatMap((override) => ['-c', override])]
    try {
      this.child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) { throw codexError('codex_process_start_failed', '无法启动官方 Codex 客户端', 503) }
    this.child.once('error', () => this.fail(codexError('codex_process_start_failed', '无法启动官方 Codex 客户端', 503)))
    this.child.once('exit', () => this.fail(codexError('codex_process_exited', '官方 Codex 客户端已退出', 503)))
    this.child.stdin.on('error', () => this.fail(codexError('codex_process_exited', '官方客户端输入已关闭', 503)))
    this.child.stdout.on('error', () => this.fail(codexError('codex_process_exited', '官方客户端输出已关闭', 503)))
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => {
      this.child.stdout.pause()
      this.readChain = this.readChain.then(async () => {
        let scanFrom = this.buffer.length
        this.buffer += chunk
        for (;;) {
          const end = this.buffer.indexOf('\n', scanFrom); if (end < 0) break
          scanFrom = 0
          const raw = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1)
          if (!raw.trim()) continue
          let message
          try { message = JSON.parse(raw) } catch { throw codexError('codex_protocol_error', '官方客户端消息格式无效') }
          await this.receive(message)
        }
      }).then(() => { if (!this.dead) this.child.stdout.resume() }).catch((error) => this.fail(error))
    })
    // Provider diagnostics may contain private URLs or tokens. Structured RPC errors are surfaced separately.
    this.child.stderr.on('data', () => {})
    // Identify the RPC integration separately from the upstream executable.
    this.identity = await this.call('initialize', {
      clientInfo: { name: CODEX_BRIDGE_NAME, title: CODEX_BRIDGE_NAME, version: '1.0.0' },
      capabilities: { experimentalApi: true, requestAttestation: false,
        mcpServerOpenaiFormElicitation: false, optOutNotificationMethods: null },
    }, { timeoutMs: startupMs })
    await this.notify('initialized', {})
    return this.identity
  }

  async receive(message) {
    if (!message || typeof message !== 'object') throw codexError('codex_protocol_error', '无效的官方客户端消息')
    if (message.method) {
      const event = Object.hasOwn(message, 'id') ? 'request' : 'notification'
      // Handlers may apply stream backpressure, but must not await another RPC
      // response here: this reader also delivers that response.
      for (const listener of this.rawListeners(event)) await listener.call(this, message)
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id); clearTimeout(pending.timer); pending.cleanup?.()
    if (message.error) pending.reject(codexError('codex_rpc_error', '官方 Codex 操作失败',
      [-32600, -32602].includes(message.error.code) ? 400 : 502,
      { rpcCode: message.error.code, rpcMethod: pending.method, rpcFailureKind: rpcFailureKind(message.error.message),
        rpcMessage: String(message.error.message || ''), rpcData: message.error.data }))
    else pending.resolve(message.result)
  }

  call(method, params, { signal, timeoutMs = this.options.rpcMs } = {}) {
    if (this.dead) return Promise.reject(codexError('codex_process_exited', '官方 Codex 客户端不可用', 503))
    if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const expire = () => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id); clearTimeout(pending.timer); pending.cleanup?.()
        reject(signal?.aborted ? new DOMException('Cancelled', 'AbortError') : codexError('codex_rpc_timeout', '官方客户端操作超时', 504,
          { rpcMethod: method, rpcFailureKind: 'timeout' }))
      }
      const timer = setTimeout(expire, timeoutMs); timer.unref?.()
      const cleanup = () => signal?.removeEventListener('abort', expire)
      this.pending.set(id, { resolve, reject, timer, cleanup, method })
      signal?.addEventListener('abort', expire, { once: true })
      this.send({ id, method, params }).catch((error) => this.fail(error))
    })
  }

  notify(method, params) { return this.send({ method, params }) }
  reply(id, result) { return this.send({ id, result }) }
  reject(id, message = '该网关未授权此客户端操作') {
    return this.send({ id, error: { code: -32601, message } })
  }

  send(message) {
    this.writeChain = this.writeChain.then(() => new Promise((resolve, reject) => {
      if (this.dead || !this.child?.stdin?.writable) return reject(codexError('codex_process_exited', '官方客户端输入已关闭', 503))
      this.child.stdin.write(JSON.stringify(message) + '\n', (error) => error ? reject(error) : resolve())
    }))
    return this.writeChain
  }

  fail(error) {
    if (this.dead) return
    this.dead = true
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.cleanup?.(); pending.reject(error) }
    this.pending.clear(); this.emit('failure', error)
    this.child?.kill('SIGTERM')
  }

  stop() {
    this.fail(codexError('codex_process_exited', '官方客户端已停止', 503))
    this.child?.stdin?.end(); this.child?.kill('SIGTERM')
  }
}
