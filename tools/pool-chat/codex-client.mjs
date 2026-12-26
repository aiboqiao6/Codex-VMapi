import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { PoolChatClient, EFFORTS } from './client.mjs'
import { ConversationStore, directory, MAX_BYTES, fault } from './store.mjs'

/** Native Codex provides the tool loop and durable thread history; this adapter only owns routing and IDs. */
export class CodexPoolClient extends PoolChatClient {
  constructor(options = {}) {
    super(options)
    const { home, codexBin = process.env.POOL_CHAT_CODEX_BIN || 'codex', cwd = process.cwd(), sandbox = 'workspace-write' } = options
    if (typeof codexBin !== 'string' || !codexBin.trim() || /[\x00-\x1f]/.test(codexBin)) throw fault('invalid_config', 'codex_bin must be a valid executable path.')
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) throw fault('invalid_config', 'Codex sandbox must be read-only, workspace-write or danger-full-access.')
    if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\x00')) throw fault('invalid_config', 'Codex working directory must be a nonempty path.')
    try { this.cwd = fs.realpathSync(cwd); if (!fs.statSync(this.cwd).isDirectory()) throw new Error() }
    catch { throw fault('invalid_config', 'Codex working directory must exist.') }
    this.codexBin = codexBin.includes('/') || codexBin.includes('\\') ? path.resolve(codexBin) : codexBin
    this.sandbox = sandbox
    this.store = new ConversationStore(home, 'codex:' + this.endpoint, this.apiKey)
    this.codexHome = path.join(this.store.home, 'codex', this.store.scope)
    directory(path.join(this.store.home, 'codex')); directory(this.codexHome)
  }
  args(state, model, effort) {
    const config = {
      model_provider: 'vm2api_pool', model, model_reasoning_effort: effort,
      approval_policy: 'never', sandbox_mode: this.sandbox,
      'model_providers.vm2api_pool.name': 'vm2api pool',
      'model_providers.vm2api_pool.base_url': this.endpoint.replace(/\/responses$/, ''),
      'model_providers.vm2api_pool.env_key': 'POOL_CHAT_CODEX_API_KEY',
      'model_providers.vm2api_pool.wire_api': 'responses',
      'model_providers.vm2api_pool.requires_openai_auth': false,
      'model_providers.vm2api_pool.request_max_retries': 0,
      'model_providers.vm2api_pool.stream_max_retries': 0,
      'shell_environment_policy.exclude': ['POOL_CHAT_CODEX_API_KEY', 'POOL_CHAT_API_KEY'],
      'web_search': 'disabled', 'analytics.enabled': false,
    }
    const args = ['exec', '--ignore-user-config', '--json', '--skip-git-repo-check']
    // CLI resume has no --cd flag. The child process cwd is also the selected workspace.
    if (state.thread_id) args.push('resume')
    for (const [key, value] of Object.entries(config)) args.push('-c', key + '=' + JSON.stringify(value))
    if (state.thread_id) args.push(state.thread_id)
    args.push('-')
    return args
  }
  async send({ model, effort, content, conversationId, onEvent, signal, cwd, sandbox } = {}) {
    // Per-turn overrides create an immutable context; parallel calls cannot mutate each other's permissions.
    if (cwd !== undefined || sandbox !== undefined) {
      const context = new CodexPoolClient({ home: this.store.home, baseUrl: this.endpoint, apiKey: this.apiKey, timeoutMs: this.timeoutMs, codexBin: this.codexBin, cwd: cwd === undefined ? this.cwd : cwd, sandbox: sandbox === undefined ? this.sandbox : sandbox })
      return context.send({ model, effort, content, conversationId, onEvent, signal })
    }
    if (typeof model !== 'string' || !model.trim() || model.length > 256 || /[\x00-\x1f]/.test(model)) throw fault('invalid_input', 'A valid model ID is required.')
    if (!EFFORTS.includes(effort)) throw fault('invalid_input', 'effort must be one of: ' + EFFORTS.join(', '))
    if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 4 * 1024 * 1024) throw fault('invalid_input', 'content must be nonempty text of at most 4 MiB.')
    if (onEvent !== undefined && typeof onEvent !== 'function') throw fault('invalid_input', 'onEvent must be a function.')
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw fault('invalid_input', 'signal must be an AbortSignal.')
    const unlock = this.store.lock(conversationId)
    try {
      const state = this.store.read(conversationId)
      if (state.pending) throw fault('pending_turn', 'The previous native turn has an uncertain outcome. Inspect history and recover explicitly before continuing.')
      if (state.cwd && state.cwd !== this.cwd) throw fault('workspace_mismatch', 'This conversation belongs to a different working directory. Use its original directory or a new conversation ID.')
      if (signal?.aborted) throw fault('request_cancelled', 'Request cancelled before starting Codex.')
      state.cwd = this.cwd
      state.pending = { request_id: randomUUID(), started_at: new Date().toISOString(), model, effort, content, engine: 'codex' }
      this.store.write(conversationId, state)
      let native
      try {
        native = await this.run(this.args(state, model, effort), content, event => {
          if (event.type === 'thread.started') {
            if (typeof event.thread_id !== 'string' || !event.thread_id || (state.thread_id && state.thread_id !== event.thread_id)) throw fault('codex_protocol', 'Codex returned an unexpected thread ID.')
            state.thread_id = event.thread_id
            this.store.write(conversationId, state)
          }
          return onEvent?.(event)
        }, signal)
      } catch (error) {
        // A process that never started could not generate or execute tools.
        if (error.code === 'codex_not_found') { state.pending = null; this.store.write(conversationId, state) }
        throw error
      }
      if (!state.thread_id) throw fault('codex_protocol', 'Codex completed without a durable thread ID.')
      const turn = { model, effort, cwd: this.cwd, sandbox: this.sandbox, input: [{ role: 'user', content: [{ type: 'input_text', text: content }] }], output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: native.text }] }], tools: native.tools, usage: native.usage, created_at: new Date().toISOString(), engine: 'codex' }
      state.turns.push(turn); state.pending = null; state.updated_at = turn.created_at
      this.store.write(conversationId, state)
      return { ok: true, engine: 'codex', conversation_id: conversationId, thread_id: state.thread_id, turn: state.turns.length, model, effort, cwd: this.cwd, sandbox: this.sandbox, text: native.text, usage: native.usage, tools: native.tools, output: turn.output }
    } finally { unlock() }
  }
  async run(args, prompt, onEvent, signal) {
    let child
    try {
      child = spawn(this.codexBin, args, { cwd: this.cwd, env: { ...process.env, CODEX_HOME: this.codexHome, POOL_CHAT_CODEX_API_KEY: this.apiKey }, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true })
    } catch { throw fault('codex_not_found', 'Cannot start local Codex. Set POOL_CHAT_CODEX_BIN to its executable path.') }
    let failure, killTimer, finished = false
    const kill = sig => {
      if (finished) return
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig); else child.kill(sig) }
      catch (error) { if (error.code !== 'ESRCH') child.kill(sig) }
    }
    const stop = error => {
      if (failure) return
      failure = error; kill('SIGTERM')
      killTimer = setTimeout(() => kill('SIGKILL'), 1000)
      killTimer.unref()
    }
    const closed = new Promise(resolve => {
      child.once('error', () => { failure = fault('codex_not_found', 'Cannot start local Codex. Set POOL_CHAT_CODEX_BIN to its executable path.') })
      child.once('close', (code, terminatedBy) => { finished = true; resolve({ code, terminatedBy }) })
    })
    const abort = () => stop(fault('request_cancelled', 'Native Codex turn cancelled. It may already have executed tools; inspect history before recovery.'))
    const timer = setTimeout(() => stop(fault('request_timeout', 'Native Codex timed out. It may already have executed tools; inspect history before recovery.')), this.timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.stderr.resume() // Native diagnostics can contain private provider data.
    child.stdin.on('error', () => {}) // EPIPE is diagnosed via the process exit.
    child.stdin.end(prompt)
    let buffer = '', total = 0, text = '', usage = null, terminal = false, turnFailed = false
    const tools = []
    const consume = async line => {
      if (!line.trim()) return
      let event
      try { event = JSON.parse(line) } catch { throw fault('codex_protocol', 'Local Codex returned invalid JSONL.') }
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw fault('codex_protocol', 'Invalid local Codex event.')
      if (event.type === 'item.completed' && event.item) {
        const item = event.item
        if (item.type === 'agent_message' && typeof item.text === 'string' && item.phase !== 'commentary') text = item.text
        if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(item.type)) tools.push(item)
      }
      if (event.type === 'turn.failed') turnFailed = true
      if (event.type === 'turn.completed') { terminal = true; usage = event.usage || null }
      try { await onEvent(event) } catch (error) { if (['codex_protocol', 'cache_io'].includes(error.code)) throw error; throw fault('event_handler_failed', 'Native event observer failed; inspect history before recovery.') }
    }
    try {
      try {
        child.stdout.setEncoding('utf8')
        for await (const part of child.stdout) {
          total += Buffer.byteLength(part)
          if (total > MAX_BYTES) throw fault('response_limit', 'Native Codex events exceeded the 32 MiB limit.')
          buffer += part
          let end
          while ((end = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); await consume(line) }
        }
        if (buffer.trim()) await consume(buffer)
      } catch (error) { stop(error.code ? error : fault('codex_protocol', 'Local Codex event stream failed.')) }
      const outcome = await closed
      if (failure) throw failure
      if (outcome.code !== 0 || turnFailed) throw fault('codex_turn_failed', 'Native Codex turn failed. Inspect native history before explicit recovery; no retry was made.', { exit_code: outcome.code })
      if (!terminal || !text.trim()) throw fault('incomplete_response', 'Native Codex exited without a complete answer. Inspect history before explicit recovery.')
      return { text, usage, tools }
    } finally {
      clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', abort)
      if (!finished) { kill('SIGTERM'); await closed }
    }
  }
}
