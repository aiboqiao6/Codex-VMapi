import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CODEX_BRIDGE_NAME, CodexAppServerRpc, codexError } from './codex-app-server-rpc.mjs'
import { normalizeAppServerRequest, historyDelta, userInput, toolOutputContent } from './codex-app-server-contract.mjs'

// Keep the original declaration order on a live thread. Compare names within
// each namespace without reordering JSON schema arrays or changing tool aliases.
function sameDeclarations(a, b) {
  if (isDeepStrictEqual(a, b)) return true
  if (a.length !== b.length) return false
  const byName = new Map(b.map(tool => [tool.type + ':' + tool.name, tool]))
  return byName.size === b.length && a.every(tool => {
    const other = byName.get(tool.type + ':' + tool.name)
    if (!other) return false
    if (tool.type !== 'namespace') return isDeepStrictEqual(tool, other)
    const { tools, ...meta } = tool
    const { tools: children, ...otherMeta } = other
    return isDeepStrictEqual(meta, otherMeta) && sameDeclarations(tools, children)
  })
}

const abortError = () => new DOMException('Cancelled', 'AbortError')
// A full-history branch may supersede cached pending RPCs, but never invent
// missing tool results. Delta callers must continue the original live turn.
function closedToolHistory(items) {
  if (!items.some((item) => item.type === 'message' && item.role === 'user')) return false
  const calls = new Map()
  for (const item of items) {
    if (['function_call', 'custom_tool_call'].includes(item.type)) {
      if (!item.call_id || calls.has(item.call_id)) return false
      calls.set(item.call_id, false)
    } else if (outputType(item)) {
      if (!calls.has(item.call_id) || calls.get(item.call_id)) return false
      calls.set(item.call_id, true)
    }
  }
  return calls.size > 0 && [...calls.values()].every(Boolean)
}
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const outputType = (item) => ['function_call_output', 'custom_tool_call_output'].includes(item.type)
const approximateTokens = (value) => Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 4)

// inject_items requires content parts. Keep caller history unchanged for historyDelta.
function injectionItem(tools, item) {
  const wire = tools.toOfficial(item)
  if (wire.type === 'message' && typeof wire.content === 'string')
    wire.content = [{ type: wire.role === 'assistant' ? 'output_text' : 'input_text', text: wire.content }]
  return wire
}

function replayItemTokens(item) {
  const { encrypted_content: encrypted, ...visible } = item
  const bytes = typeof encrypted === 'string' ? Buffer.byteLength(encrypted) : 0
  // Estimate opaque items using the same model-visible ratios as Codex core.
  const opaque = item.type === 'reasoning' ? Math.max(0, bytes / 4 - 650) : bytes / 3
  return approximateTokens(visible) + Math.ceil(opaque / 4)
}

function replayBatches(items, budget, tailTokens) {
  const batches = []
  const pending = new Set()
  let start = 0, boundary = 0, tokens = 0, closedTokens = 0
  for (const [index, item] of items.entries()) {
    const cost = replayItemTokens(item)
    if (tokens + cost > budget && boundary > start) {
      batches.push(items.slice(start, boundary))
      start = boundary
      tokens -= closedTokens
    }
    tokens += cost
    if (['function_call', 'custom_tool_call'].includes(item.type) && item.call_id) pending.add(item.call_id)
    if (outputType(item)) pending.delete(item.call_id)
    if (!pending.size) {
      boundary = index + 1
      closedTokens = tokens
    }
  }
  if (tailTokens && tokens + tailTokens > budget && boundary > start) {
    batches.push(items.slice(start, boundary))
    start = boundary
  }
  batches.push(items.slice(start))
  return batches
}
const iso = (seconds) => Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null
const windowView = (v) => v ? { used_percent: v.usedPercent, window_minutes: v.windowDurationMins, resets_at: v.resetsAt } : null
export function quotaView(snapshot) {
  const view = (v) => ({ limit_id: v.limitId, limit_name: v.limitName, normal_model_slug: v.normalModelSlug,
    primary: windowView(v.primary), secondary: windowView(v.secondary), plan_type: v.planType,
    spend_control_reached: v.spendControlReached, rate_limit_reached_type: v.rateLimitReachedType,
    credits: v.credits ? { has_credits: v.credits.hasCredits, unlimited: v.credits.unlimited, balance: v.credits.balance } : null })
  const keyed = Object.entries(snapshot.rateLimitsByLimitId || {})
  const rows = keyed.length ? keyed.map(([id, row]) => row && ({ ...row, limitId: row.limitId || id })) : [snapshot.rateLimits]
  return { rate_limits: rows.filter(Boolean).map(view), ordinary_usage_allowed: snapshot.ordinaryUsageAllowed,
    account_id: snapshot.accountId, reset_credits: snapshot.rateLimitResetCredits ? {
      available_count: snapshot.rateLimitResetCredits.availableCount,
      credits: snapshot.rateLimitResetCredits.credits?.map((c) => ({ id: c.id, status: c.status,
        reset_type: c.resetType === 'codexRateLimits' ? 'codex_rate_limits' : c.resetType,
        granted_at: iso(c.grantedAt), expires_at: iso(c.expiresAt), title: c.title, description: c.description })) ?? null,
    } : null }
}
const usageView = (u) => u ? { input_tokens: u.inputTokens, output_tokens: u.outputTokens, total_tokens: u.totalTokens,
  input_tokens_details: { cached_tokens: u.cachedInputTokens, cache_write_tokens: u.cacheWriteInputTokens },
  output_tokens_details: { reasoning_tokens: u.reasoningOutputTokens } } : null
const emptyUsage = () => ({ input_tokens: 0, output_tokens: 0, total_tokens: 0,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } })
function addUsage(previous, next) {
  if (!next) return previous
  const total = previous || emptyUsage()
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens']) total[key] += next[key] || 0
  for (const key of ['cached_tokens', 'cache_write_tokens']) total.input_tokens_details[key] += next.input_tokens_details[key] || 0
  total.output_tokens_details.reasoning_tokens += next.output_tokens_details.reasoning_tokens || 0
  return total
}
function turnFailure(value) {
  // The pinned official client reports some structured HTTP failures as
  // `other`. Classify this known compatibility error without leaking arbitrary
  // provider messages, URLs or request data to API callers.
  const diagnostics = [value?.message, value?.additionalDetails].filter((v) => typeof v === 'string')
  if (diagnostics.some((v) => /invalid_encrypted_content|Encrypted content item_id did not match the target item id/.test(v)))
    return codexError('invalid_encrypted_content', '上游无法校验加密历史，请保留其原始输入项 ID 与加密内容配对', 400,
      { failure_kind: 'upstream', upstream_status: 400 })
  if (diagnostics.some((v) => v.includes('This request does not support user-supplied input item IDs.')))
    return codexError('unsupported_parameter', '上游不接受调用方提供的输入项 ID，请更新历史回放适配', 400,
      { failure_kind: 'upstream', upstream_status: 400, param: 'input' })
  const info = value?.codexErrorInfo
  const kind = typeof info === 'string' ? info : info && Object.keys(info)[0]
  const upstream = typeof info === 'object' ? info?.[kind]?.httpStatusCode : null
  if (kind === 'contextWindowExceeded')
    return codexError('context_length_exceeded', 'The input exceeds the model context window. Compact or shorten the conversation and retry.', 400,
      { failure_kind: 'upstream', upstream_status: 400, param: 'input' })
  if (kind === 'cyberPolicy')
    return codexError('content_policy_violation', '上游策略拒绝了本次请求（cyberPolicy）', 400,
      { failure_kind: 'content_policy' })
  const status = Number.isInteger(upstream) && upstream >= 400 && upstream < 600 ? upstream
    : kind === 'unauthorized' ? 401 : ['usageLimitExceeded', 'rateLimitExceeded'].includes(kind) ? 429
    : kind === 'badRequest' ? 400 : 502
  return codexError(status === 401 ? 'login_required' : kind === 'usageLimitExceeded' ? 'usage_limit_exceeded'
    : kind === 'rateLimitExceeded' ? 'rate_limit_exceeded' : 'codex_turn_failed',
  `官方客户端回合失败${kind ? `（${kind}）` : ''}`, status,
  { failure_kind: status === 401 ? 'auth_unauthorized' : 'upstream', upstream_status: upstream || undefined })
}

/** Owns official threads over local RPC. It never sends OpenAI HTTP or executes caller tools. */
export class CodexAppServerHost {
  constructor({ rpc, binary, home, cwd, proxy, extraEnv, maxActive = 16,
    toolWaitMs = 30000, requestMs = 30 * 60000, requestIdleMs = 10 * 60000,
    toolIdleMs = 30 * 60000, sessionIdleMs = 30 * 60000, cleanupGraceMs = 10_000, refreshStamp,
    maxHistoryBytes = 128 * 1024 * 1024, publishAccountSnapshot = () => {} } = {}) {
    for (const value of [requestMs, requestIdleMs])
      if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647)
        throw new TypeError('native request timeouts must be positive integer milliseconds')
    this.rpc = rpc || new CodexAppServerRpc({ binary, home, cwd, proxy, extraEnv })
    this.cwd = cwd; this.home = home; this.sessions = new Map(); this.responses = new Map(); this.byThread = new Map()
    this.maxActive = maxActive; this.toolWaitMs = toolWaitMs
    this.cachedQuota = null
    this.publishAccountSnapshot = publishAccountSnapshot
    this.requestMs = requestMs; this.requestIdleMs = requestIdleMs
    this.toolIdleMs = toolIdleMs; this.activeCount = 0
    this.sessionIdleMs = sessionIdleMs; this.cleanupGraceMs = cleanupGraceMs
    this.maxHistoryBytes = maxHistoryBytes; this.historyBytes = 0
    this.refreshStamp = refreshStamp || (() => {
      try { return JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).last_refresh || null }
      catch { throw codexError('codex_credentials_unreadable', '无法读取官方凭据的刷新时间', 503) }
    })
    // These listeners only update state/enqueue writes; awaiting RPC here deadlocks the JSONL reader.
    this.rpc.on('notification', (message) => this.notification(message))
    this.rpc.on('request', (message) => this.serverRequest(message))
    this.rpc.on('failure', (error) => {
      this.dead = true
      for (const session of this.sessions.values()) { session.failure = error; this.wake(session); session.job?.reject(error) }
    })
  }

  async start() { this.identity = await this.rpc.start(); return this.identity }
  stop() {
    for (const session of this.sessions.values()) clearTimeout(session.idleTimer)
    this.rpc.stop()
  }

  async request(request, options = {}) {
    if (options.signal?.aborted) throw abortError()
    // Validate before starting the official executable (which may perform its normal network lifecycle).
    const normalized = request.operation === 'responses' ? normalizeAppServerRequest(request.body) : null
    if (request.operation === 'auxiliary') throw codexError('unsupported_official_client_endpoint',
      '官方 app-server 没有对应的直连搜索或 Images API；请使用官方客户端支持的回合工具', 501)
    await this.start()
    if (request.operation !== 'responses') return this.account(request, options)
    if (this.activeCount >= this.maxActive) throw codexError('native_busy', '官方客户端并发已满', 429)
    this.activeCount++
    try { return await this.responsesRequest(request, normalized, options) }
    finally { this.activeCount-- }
  }

  async account(request, { signal } = {}) {
    const options = { signal }
    if (request.operation === 'quota_read') {
      const result = quotaView(await this.rpc.call('account/rateLimits/read', {}, options))
      if (!result.rate_limits.some((row) => [row.primary, row.secondary].some((window) =>
        Number.isFinite(window?.used_percent))))
        throw codexError('native_quota_missing', '官方客户端未返回额度窗口', 502)
      const observed_at = Date.now()
      this.cachedQuota = { ...result, observed_at, rate_limits: result.rate_limits.map(row => ({ ...row, observed_at })) }
      this.publishAccountSnapshot(this.cachedQuota)
      return this.cachedQuota
    }
    if (request.operation === 'auth_refresh') {
      const before = this.refreshStamp()
      const result = await this.rpc.call('account/read', { refreshToken: true }, options)
      if (!result.account) throw codexError('login_required', '官方客户端需要重新登录', 401)
      // The official RPC can return a cached account after a transient refresh
      // failure. Only its persisted timestamp proves that credentials rotated.
      const after = this.refreshStamp()
      if (!after || after === before) throw codexError('auth_refresh_unconfirmed', '官方客户端未确认凭据已刷新，请稍后重试', 502,
        { failure_kind: 'auth_refresh_transient' })
      return { refreshed: true }
    }
    if (request.operation === 'credits_consume') {
      if (typeof request.idempotency_key !== 'string' || !request.idempotency_key.trim())
        throw codexError('invalid_request', '换签请求缺少幂等键', 400)
      const previous = this.cachedQuota
      const result = await this.rpc.call('account/rateLimitResetCredit/consume', {
        idempotencyKey: request.idempotency_key, ...(request.credit_id ? { creditId: request.credit_id } : {}),
      }, options)
      const codes = { reset: 'reset', alreadyRedeemed: 'already_redeemed', nothingToReset: 'nothing_to_reset', noCredit: 'no_credit' }
      if (['reset', 'alreadyRedeemed'].includes(result.outcome) && previous === this.cachedQuota) {
        this.cachedQuota = null
        this.publishAccountSnapshot(null)
      }
      if (!codes[result.outcome]) throw codexError('codex_protocol_error', '官方客户端返回未知换签结果')
      return { code: codes[result.outcome], windows_reset: ['reset', 'alreadyRedeemed'].includes(result.outcome) ? 1 : 0,
        idempotency_key: request.idempotency_key }
    }
    if (request.operation === 'models_read') {
      const models = []; let cursor = null
      do {
        const page = await this.rpc.call('model/list', { includeHidden: true, limit: 100, cursor }, options)
        if (!Array.isArray(page.data)) throw codexError('codex_protocol_error', '官方客户端模型列表格式无效')
        models.push(...page.data.map((m) => ({ slug: m.model, display_name: m.displayName, description: m.description,
          visibility: m.hidden ? 'hide' : 'list', default_reasoning_level: m.defaultReasoningEffort,
          supported_reasoning_levels: m.supportedReasoningEfforts?.map((e) => ({ effort: e.reasoningEffort, description: e.description })),
          service_tiers: m.serviceTiers, input_modalities: m.inputModalities })))
        if (page.nextCursor === cursor && cursor) throw codexError('codex_protocol_error', '官方模型列表游标未前进')
        cursor = page.nextCursor
        if (models.length > 10000) throw codexError('codex_protocol_error', '官方模型列表超过限制')
      } while (cursor)
      return { models }
    }
    throw codexError('invalid_account_operation', '未知账号操作', 400)
  }

  async createSession(key, normalized, scope) {
    const session = { key, scope, normalized: { ...normalized, items: [] }, history: [], historyBytes: 0, pending: new Map(), expected: new Set(),
      announced: new Set(), rawItems: new Set(), rawResponses: new Set(),
      carried: { output: [], usage: null }, lastUsed: Date.now(),
      waiters: new Set(), busy: true, running: false, acceptRaw: false, turnId: null, lastResponseId: null }
    this.sessions.set(key, session)
    try {
      const { config = {} } = await this.rpc.call('config/read', { cwd: this.cwd, includeLayers: false })
      const mcp = config.mcp_servers || {}
      if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp))
        throw codexError('codex_config_invalid', '官方 MCP 配置无效', 503)
      const overrides = Object.fromEntries(Object.keys(mcp).map((name) => {
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw codexError('codex_config_invalid', '官方 MCP 名称无法安全隔离', 503)
        return [`mcp_servers.${name}.enabled`, false]
      }))
      const result = await this.rpc.call('thread/start', { model: normalized.model, cwd: this.cwd,
        threadSource: 'user',
        approvalPolicy: 'never', sandbox: 'read-only', environments: [],
        config: { ...overrides, web_search: normalized.webSearchMode || 'disabled' },
        ...([normalized.instructions, normalized.gatewayInstructions].some(Boolean)
          ? { developerInstructions: [normalized.instructions, normalized.gatewayInstructions].filter(Boolean).join('\n\n') } : {}),
        dynamicTools: normalized.tools.specs, experimentalRawEvents: true })
      session.threadId = result.thread.id; this.byThread.set(session.threadId, session)
      return session
    } catch (error) { this.removeSession(session); throw error }
  }

  removeSession(session) {
    if (session.removed) return
    session.removed = true
    clearTimeout(session.idleTimer)
    this.sessions.delete(session.key); this.byThread.delete(session.threadId)
    this.historyBytes -= session.historyBytes
    for (const [id, mapped] of this.responses) if (mapped === session) this.responses.delete(id)
    if (session.threadId && !this.dead) {
      if (session.failure)
        for (const { id } of session.pending.values()) void this.rpc.reject(id).catch(() => {})
      void this.rpc.call('thread/unsubscribe', { threadId: session.threadId }).catch(() => {})
    }
    session.pending.clear()
  }

  retentionMs(session) {
    if (session.expected.size) return this.toolIdleMs
    if (session.residentScheduled) return 48 * 3600_000
    if (this.sessionIdleMs !== 1800000 || this.historyBytes >= this.maxHistoryBytes * .8) return this.sessionIdleMs
    const tokens = session.historyBytes / 4
    return tokens >= 500000 ? 4 * 3600_000 : tokens >= 100000 ? 2 * 3600_000 : this.sessionIdleMs
  }

  scheduleExpiry(session) {
    clearTimeout(session.idleTimer)
    if (session.removed || session.busy) return
    if (session.failure) {
      if (!session.running) this.removeSession(session)
      else {
        // An interrupted turn may never deliver its terminal notification.
        session.idleTimer = setTimeout(() => {
          if (session.removed || session.busy || !session.failure) return
          console.warn('[codex-native] session cleanup', { code: session.failure.code, reason: 'terminal_notification_timeout' })
          this.removeSession(session)
        }, this.cleanupGraceMs)
        session.idleTimer.unref?.()
      }
      return
    }
    session.idleTimer = setTimeout(() => {
      if (session.removed || session.busy) return
      if (session.running) {
        session.failure = codexError('codex_tool_session_expired', '会话等待已过期，请用完整历史重新发起', 409)
        this.interrupt(session)
        this.scheduleExpiry(session)
      } else this.removeSession(session)
    }, this.retentionMs(session))
    session.idleTimer.unref?.()
  }

  appendHistory(session, items) {
    const bytes = Buffer.byteLength(JSON.stringify(items))
    if (session.historyBytes + bytes > this.maxHistoryBytes)
      throw codexError('codex_history_capacity', '官方会话历史达到本地内存上限，请缩短历史', 413)
    while (this.historyBytes + bytes > this.maxHistoryBytes) {
      const idle = [...this.sessions.values()].filter((s) => s !== session && !s.busy && !s.running && !s.expected.size)
        .sort((a,b) => {
          // A repeatedly used history gets a bounded grace period, never permanent protection.
          const score = s => s.lastUsed + Math.min(6, s.reuses || 0) * 60000
          return score(a) - score(b)
        })[0]
      if (!idle) throw codexError('codex_history_capacity', '官方会话历史达到本地内存上限，请缩短历史或等待其他回合结束', 413)
      this.removeSession(idle)
    }
    session.history.push(...structuredClone(items)); session.historyBytes += bytes; this.historyBytes += bytes
  }

  replayBudget(normalized) {
    let window = 128000
    if (this.home) {
      try {
        const { models } = JSON.parse(fs.readFileSync(path.join(this.home, 'models_cache.json'), 'utf8'))
        const model = models?.find((entry) => entry.slug === normalized.model)
        if (Number.isSafeInteger(model?.context_window) && model.context_window > 0) {
          const percent = model.effective_context_window_percent
          window = model.context_window * (percent > 0 && percent <= 100 ? percent : 95) / 100
        }
      } catch { /* The catalog may be absent on a new container. */ }
    }
    const declarations = approximateTokens([normalized.tools.specs, normalized.instructions, normalized.gatewayInstructions])
    // Reserve space for native instructions, the previous checkpoint and estimation error.
    return Math.max(8000, Math.floor(window * 0.65) - declarations)
  }

  async compactReplay(session, signal) {
    const compact = { turnId: null, installed: false, completed: false, error: null }
    session.replayCompaction = compact
    try {
      await this.rpc.call('thread/compact/start', { threadId: session.threadId }, { signal })
      await this.waitFor(session, () => compact.completed, this.requestMs, signal)
      if (compact.error) throw compact.error
      if (!compact.installed)
        throw codexError('codex_compaction_incomplete', '官方客户端未完成历史压缩', 502)
    } finally {
      session.replayCompaction = null
    }
  }

  // In 0.177.3 a blocked dynamic call holds the turn open. Core queues injected
  // messages after the tool batch. Never release a result before the RPC ack.
  async queueToolContext(session, context, outputs, signal) {
    const turnId = session.turnId
    session.busy = true
    let injecting = false
    try {
      // rawResponse/completed can reach the caller before item/tool/call.
      // Wait for the first RPC only: core can dispatch the others serially.
      if (!session.pending.size) {
        await this.waitFor(session, () => session.pending.size || !session.running,
          Math.min(1000, this.toolWaitMs, this.requestMs, this.requestIdleMs), signal)
      }
      if (!session.running || session.turnId !== turnId || session.carried.output.length ||
        session.carried.awaitingRaw || session.carried.usage) return false
      for (const [id, rpc] of session.pending) {
        if (!outputs.has(id) || rpc.params.turnId !== turnId) return false
      }
      const items = context.map(item => injectionItem(session.normalized.tools, item))
      injecting = true
      await this.rpc.call('thread/inject_items', { threadId: session.threadId, items },
        { signal, timeoutMs: Math.min(5000, this.requestMs, this.requestIdleMs) })
      if (signal?.aborted) throw abortError()
      if (session.failure) throw session.failure
      return session.running && session.turnId === turnId
    } catch (error) {
      // Explicit rejection leaves the old batch untouched. An ambiguous write
      // must invalidate the thread so a retry cannot append the same tail twice.
      if (!signal?.aborted && !session.failure &&
        (error.code === 'codex_rpc_error' || error.code === 'codex_tool_request_timeout')) return false
      session.busy = false
      if (injecting) {
        session.failure ||= error
        this.interrupt(session)
      }
      this.scheduleExpiry(session)
      throw error
    }
  }

  async responsesRequest(request, normalized, { signal, onEvent, onReplayProgress } = {}) {
    const scope = typeof request.caller_scope === 'string' ? request.caller_scope : 'internal'
    let session
    if (normalized.previousResponseId) {
      session = this.responses.get(normalized.previousResponseId)
      if (!session || session.scope !== scope || session.lastResponseId !== normalized.previousResponseId)
        throw codexError('codex_session_missing', '找不到此账号当前进程的响应，或响应已被后续回合替代；请发送完整历史', 409)
    } else if (request.thread_id) session = this.sessions.get(JSON.stringify([scope, request.thread_id]))
    let thread = !session ? 'new' : session.failure ? 'failed' : 'reuse'
    if (session?.busy) throw codexError('codex_session_busy', '同一官方会话已有请求进行中', 409)
    // Pin gateway additions to the logical conversation, including tool continuations
    // and history rebases. Saving settings must not change an active caller's policy.
    normalized = { ...normalized, gatewayInstructions: session?.normalized.gatewayInstructions ??
      (typeof request.gateway_instructions === 'string' ? request.gateway_instructions.slice(0, 64000) : '') }
    if (session?.failure) {
      // An explicit full-history retry may start a new official thread once
      // the failed turn has ended; delta retries must never replay blindly.
      if (normalized.previousResponseId) throw session.failure
      if (session.running) {
        if (!closedToolHistory(normalized.items)) throw session.failure
        const failure = session.failure
        session.busy = true; session.rebasing = true; session.failure = null
        try { await this.stopForRebase(session, signal) }
        catch (error) {
          session.failure = failure; session.busy = false; session.rebasing = false
          this.scheduleExpiry(session)
          throw error
        }
      }
      this.removeSession(session); session = null
    }
    if (session) {
      const tools = normalized.hasToolDeclarations ? normalized.tools : session.normalized.tools
      const instructions = normalized.hasInstructions ? normalized.instructions : session.normalized.instructions
      const webSearchMode = normalized.hasToolDeclarations ? normalized.webSearchMode : session.normalized.webSearchMode
      normalized = { ...normalized, tools, instructions, webSearchMode, fingerprint: JSON.stringify([instructions, tools.specs, webSearchMode]) }
    }
    const settingsChanged = session && (session.normalized.instructions !== normalized.instructions ? 'instructions' :
      session.normalized.webSearchMode !== normalized.webSearchMode ? 'search' :
      !sameDeclarations(session.normalized.tools.specs, normalized.tools.specs) ? 'tools' : null)
    const requestedSettings = normalized
    let continuingTools = !!session?.expected.size
    // A pending official turn owns its original declarations until every result
    // is delivered. New tool definitions take effect at the next user turn.
    if (settingsChanged && continuingTools)
      normalized = { ...normalized, tools: session.normalized.tools, instructions: session.normalized.instructions,
        webSearchMode: session.normalized.webSearchMode,
        fingerprint: session.normalized.fingerprint }
    const format = request.input_format || 'openai.responses'
    if (session?.inputFormat && session.inputFormat !== format)
      throw codexError('codex_session_settings_changed', '已有会话的输入协议改变，请使用新的 session_id', 409)
    let historyReplaced = false
    let items = normalized.items
    let replacePending = false
    if (session && !normalized.previousResponseId) {
      try { items = historyDelta(session.history, normalized.items, format) }
      catch (error) {
        if (error.code !== 'codex_history_mismatch' || continuingTools && !closedToolHistory(normalized.items)) throw error
        // Full-history callers own their context (edits, compaction, branches).
        // Rebase through a fresh thread instead of mutating old official state.
        historyReplaced = true
        replacePending = continuingTools
      }
    }
    if (continuingTools && !normalized.previousResponseId && closedToolHistory(normalized.items)) {
      const results = items.filter(outputType)
      const batchMatches = results.length === session.expected.size &&
        new Set(results.map((item) => item.call_id)).size === results.length &&
        results.every((item) => session.expected.has(item.call_id))
      const firstContext = items.findIndex((item) => !outputType(item))
      const contextMatches = firstContext < 0 || items.slice(firstContext).every((item) =>
        item.type === 'agent_message' || (item.type === 'message' && ['user', 'developer', 'system'].includes(item.role)))
      replacePending ||= !batchMatches || !contextMatches
    }
    if (replacePending) {
      thread = historyReplaced ? 'history' : 'tool_batch'
      session.busy = true; session.rebasing = true
      try {
        if (session.running) {
          await this.stopForRebase(session, signal)
        }
        for (const item of normalized.items) requestedSettings.tools.toOfficial(item)
      } catch (error) {
        session.busy = false; session.rebasing = false
        this.scheduleExpiry(session)
        throw error
      }
      const key = session.key
      this.removeSession(session)
      session = await this.createSession(key, requestedSettings, scope)
      items = normalized.items; normalized = requestedSettings; continuingTools = false
      historyReplaced = false
    }
    if (continuingTools && (normalized.model !== session.normalized.model ||
      ['effort', 'summary', 'serviceTier', 'outputSchema'].some((key) => normalized[key] != null &&
        JSON.stringify(normalized[key]) !== JSON.stringify(session.normalized[key]))))
      throw codexError('codex_session_settings_changed', '工具输出继续同一官方回合，不能同时修改模型或回合设置', 409)
    // Validate the entire batch before replying to any dynamic calls.
    let outputs, trailingContext = []
    if (continuingTools) {
      const firstContext = items.findIndex((item) => !outputType(item))
      const resultItems = firstContext < 0 ? items : items.slice(0, firstContext)
      const context = firstContext < 0 ? [] : items.slice(firstContext)
      if (context.some((item) => item.type !== 'agent_message' && (item.type !== 'message' || !['user','developer','system'].includes(item.role))))
        throw codexError('codex_tool_outputs_required', '工具输出后仅支持追加用户或上下文消息', 409)
      trailingContext = context
      outputs = new Map(resultItems.map((item) => {
        if (!outputType(item) || typeof item.call_id !== 'string') throw codexError('codex_tool_outputs_required', '此回合正在等待完整工具输出', 409)
        return [item.call_id, { item, content: toolOutputContent(item) }]
      }))
      if (outputs.size !== resultItems.length || outputs.size !== session.expected.size || [...outputs.keys()].some((id) => !session.expected.has(id)))
        throw codexError('codex_tool_outputs_required', '工具输出必须与待处理的 call_id 完整对应', 409)
    } else {
      if (items.at(-1)?.type === 'message' && items.at(-1).role === 'user') userInput(items.at(-1))
      for (const item of items) normalized.tools.toOfficial(item)
    }
    let replacementKey
    if (trailingContext.length && !settingsChanged && session.running && session.turnId &&
      String(this.identity?.userAgent || '').split(/\s/, 1)[0] === `${CODEX_BRIDGE_NAME}/0.177.3`) {
      for (const item of trailingContext) if (item.role === 'user') userInput(item)
      if (await this.queueToolContext(session, trailingContext, outputs, signal)) trailingContext = []
    }
    if (trailingContext.length) {
      thread = 'tool_context'
      session.busy = true
      session.rebasing = true
      try {
        // Unverified clients, changed declarations or no matching live RPC:
        // stop before restoring the complete batch and context in order.
        await this.stopForRebase(session, signal)
        items = [...session.history, ...items]
        normalized = requestedSettings
        for (const item of items) normalized.tools.toOfficial(item)
      } catch (error) {
        session.busy = false; session.rebasing = false
        this.scheduleExpiry(session)
        throw error
      }
      replacementKey = session.key
      this.removeSession(session); session = null; continuingTools = false
    }
    if (session && (settingsChanged || historyReplaced) && !continuingTools && !replacePending) {
      thread = historyReplaced ? 'history' : settingsChanged
      session.busy = true
      try {
        if (session.running) await this.waitFor(session, () => !session.running, 5000, signal)
        // Dynamic tools are immutable on the pinned official thread. Use its
        // supported new-thread/history APIs and preserve all caller history.
        if (!historyReplaced) items = [...session.history, ...items]
        for (const item of items.slice(0, -1)) normalized.tools.toOfficial(item)
      } catch (error) {
        session.busy = false
        this.scheduleExpiry(session)
        throw error
      }
      replacementKey = session.key
      this.removeSession(session); session = null
    }
    const freshThread = !session || replacePending
    if (!session) session = await this.createSession(replacementKey || JSON.stringify([scope, request.thread_id || randomUUID()]), normalized, scope)
    else session.busy = true
    session.residentScheduled ||= scope === 'master' && request.resident_scheduled === true
    session.inputFormat = format
    if (!continuingTools) session.normalized = { ...normalized, items: [] }
    clearTimeout(session.idleTimer)
    const timeout = AbortSignal.timeout(this.requestMs)
    const idle = new AbortController()
    const combined = AbortSignal.any([timeout, idle.signal, ...(signal ? [signal] : [])])
    let idleTimer
    const touch = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => idle.abort(new DOMException('Native turn inactive', 'TimeoutError')), this.requestIdleMs)
      idleTimer.unref?.()
    }
    const carried = continuingTools ? session.carried : { output: [], usage: null }
    session.carried = { output: [], usage: null }
    const done = deferred(), job = { ...done, onEvent, responseId: `resp_${randomUUID().replaceAll('-', '')}`,
      output: [], indices: new Map(), added: new Set(), parts: new Set(), chain: Promise.resolve(), queuedBytes: 0,
      cache: { thread, replay_tokens: 0, compact_tokens: 0 },
      usage: carried.usage, awaitingRaw: carried.awaitingRaw || false,
      upstreamResponseId: continuingTools ? session.lastUpstreamResponseId : null,
      settled: false, sequence: 0, touch }
    // Always handle a rejection while RPC setup is still being awaited.
    void done.promise.catch(() => {})
    session.job = job
    const abort = () => {
      session.failure = combined.reason?.name === 'TimeoutError'
        ? codexError('codex_request_timeout', timeout.aborted ? '官方客户端回合达到总时长上限' : '官方客户端回合长时间无进度', 504,
          { failure_kind: 'timeout' }) : abortError()
      job.reject(session.failure); this.wake(session); this.interrupt(session)
    }
    combined.addEventListener('abort', abort, { once: true })
    touch()
    try {
      if (combined.aborted) { abort(); throw session.failure }
      if (continuingTools) {
        this.appendHistory(session, items)
        this.emit(session, { type: 'response.created', response: { id: job.responseId, object: 'response', status: 'in_progress', output: [] } })
        for (const item of carried.output) this.outputItem(session, item)
        // Official dynamic handlers can serialize dispatch. The full caller batch
        // is already validated above; reply as RPCs arrive so the next can run.
        const remaining = new Map(outputs)
        while (remaining.size) {
          await this.waitFor(session, () => [...remaining.keys()].some((id) => session.pending.has(id)), this.toolWaitMs, combined)
          const [id, output] = [...remaining].find(([id]) => session.pending.has(id))
          const requestId = session.pending.get(id).id
          session.pending.delete(id); session.expected.delete(id); remaining.delete(id)
          await this.rpc.reply(requestId, { contentItems: output.content, success: true })
        }
        this.publishPendingTool(session)
      } else {
        session.acceptRaw = false
        if (session.running) await this.waitFor(session, () => !session.running, 5000, combined)
        const hasUserTail = items.at(-1)?.type === 'message' && items.at(-1).role === 'user'
        const history = hasUserTail ? items.slice(0, -1) : items
        // A new container has no copy of the old thread's compressed context.
        // Put replay history through the official compactor before its first user turn.
        if (freshThread) job.cache.replay_tokens = history.reduce((sum, item) => sum + replayItemTokens(item), 0)
        const batches = freshThread && history.length
          ? replayBatches(history, this.replayBudget(normalized), hasUserTail ? replayItemTokens(items.at(-1)) : 0)
          : [history]
        for (const [index, batch] of batches.entries()) {
          if (batch.length) await this.rpc.call('thread/inject_items', {
            threadId: session.threadId, items: batch.map((item) => injectionItem(normalized.tools, item)),
          }, { signal: combined })
          if (index < batches.length - 1) {
            onReplayProgress?.()
            await this.compactReplay(session, combined)
          }
        }
        this.appendHistory(session, items); session.running = true; session.turnId = null
        session.lastUpstreamResponseId = null; session.announced.clear()
        session.rawItems.clear(); session.rawResponses.clear()
        session.acceptRaw = true
        this.emit(session, { type: 'response.created', response: { id: job.responseId, object: 'response', status: 'in_progress', output: [] } })
        const started = await this.rpc.call('turn/start', { threadId: session.threadId, input: hasUserTail ? userInput(items.at(-1)) : [],
          turnTrigger: 'user',
          // Tools execute at the caller, inside its own permission boundary. The bridge's
          // read-only bootstrap policy must not be advertised as the caller's filesystem policy.
          sandboxPolicy: { type: 'externalSandbox', networkAccess: 'enabled' },
          model: normalized.model, ...(normalized.effort ? { effort: normalized.effort } : {}),
          ...(normalized.summary ? { summary: normalized.summary } : {}),
          ...(normalized.serviceTier ? { serviceTierForTurn: normalized.serviceTier } : {}),
          ...(normalized.outputSchema ? { outputSchema: normalized.outputSchema } : {}), environments: [] }, { signal: combined })
        session.turnId ||= started.turn.id
      }
      return await done.promise
    } catch (error) {
      session.failure = error
      if (!combined.aborted) this.interrupt(session)
      throw error
    } finally {
      clearTimeout(idleTimer)
      combined.removeEventListener('abort', abort)
      session.job = null; session.busy = false
      session.lastUsed = Date.now()
      this.scheduleExpiry(session)
    }
  }

  async stopForRebase(session, signal) {
    if (!session.running) return
    try {
      await this.rpc.call('turn/interrupt', { threadId: session.threadId, turnId: session.turnId }, { signal })
    } catch (error) {
      // Completion may arrive while the interrupt RPC is in flight. Only an
      // observed completion permits ignoring its subsequent rejection.
      if (signal?.aborted || session.running || error.code !== 'codex_rpc_error') throw error
    }
    await this.waitFor(session, () => !session.running, 5000, signal)
  }

  interrupt(session) {
    if (session.running && session.turnId && !this.dead)
      void this.rpc.call('turn/interrupt', { threadId: session.threadId, turnId: session.turnId }).catch(() => {})
  }
  wake(session) { for (const wake of session.waiters) wake() }
  waitFor(session, predicate, ms, signal) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!session.failure && !signal?.aborted && !predicate()) return
        clearTimeout(timer); session.waiters.delete(check); signal?.removeEventListener('abort', check)
        if (session.failure || signal?.aborted) reject(session.failure || abortError()); else resolve()
      }
      const timer = setTimeout(() => {
        session.waiters.delete(check); signal?.removeEventListener('abort', check)
        reject(codexError('codex_tool_request_timeout', '官方客户端尚未交付对应工具请求', 504))
      }, ms)
      session.waiters.add(check); signal?.addEventListener('abort', check, { once: true }); check()
    })
  }

  emit(session, event) {
    const job = session.job
    if (!job || job.settled) return
    job.touch()
    const bytes = Buffer.byteLength(JSON.stringify(event)); job.queuedBytes += bytes
    if (job.queuedBytes > 16 * 1024 * 1024) {
      session.failure = codexError('codex_slow_consumer', '响应消费者过慢', 503)
      job.reject(session.failure); this.interrupt(session); return
    }
    job.chain = job.chain.then(() => job.onEvent?.({ ...event, sequence_number: job.sequence++ }))
      .finally(() => { job.queuedBytes -= bytes })
    void job.chain.catch((error) => { session.failure = error; job.reject(error); this.interrupt(session) })
  }
  index(job, id) {
    if (!job.indices.has(id)) job.indices.set(id, job.indices.size)
    return job.indices.get(id)
  }
  addItem(session, item) {
    const job = session.job, id = item.id || item.call_id || `output-${job.output.length}`
    const index = this.index(job, id)
    if (!job.added.has(id)) {
      job.added.add(id)
      const initial = item.type === 'message' ? { ...item, status: 'in_progress', content: [] }
        : item.type === 'function_call' ? { ...item, arguments: '' }
        : item.type === 'custom_tool_call' ? { ...item, input: '' } : item
      this.emit(session, { type: 'response.output_item.added', output_index: index, item: initial })
    }
    return index
  }
  outputItem(session, item) {
    const job = session.job, index = this.addItem(session, item)
    if (item.type === 'message') for (const [contentIndex, part] of (item.content || []).entries()) {
      if (part.type === 'output_text') this.emit(session, { type: 'response.output_text.done',
        item_id: item.id, output_index: index, content_index: contentIndex, text: part.text })
      this.emit(session, { type: 'response.content_part.done', item_id: item.id, output_index: index, content_index: contentIndex, part })
    }
    if (['function_call', 'custom_tool_call'].includes(item.type)) this.emit(session, {
      type: item.type === 'function_call' ? 'response.function_call_arguments.done' : 'response.custom_tool_call_input.done',
      item_id: item.id, output_index: index, name: item.name,
      ...(item.type === 'function_call' ? { arguments: item.arguments } : { input: item.input }),
    })
    job.output.push(item)
    this.emit(session, { type: 'response.output_item.done', output_index: index, item })
  }
  /** Model-selected code mode can invoke a dynamic tool inside exec. The
   * public item/tool/call RPC is authoritative even without a raw model call.
   * Nested calls are exposed one at a time; further RPCs stay queued, so no
   * guessed debounce or partial parallel batch is needed. */
  publishPendingTool(session) {
    const job = session.job
    if (!job || job.settled || !session.lastUpstreamResponseId || session.expected.size || job.awaitingRaw) return
    const declared = job.output.filter((item) => ['function_call', 'custom_tool_call'].includes(item.type) &&
      session.normalized.tools.clientBinding(item) && !session.announced.has(item.call_id))
    if (declared.length) {
      session.expected = new Set(declared.map((item) => item.call_id)); this.complete(session); return
    }
    const next = [...session.pending.values()].find(({ params }) => !session.announced.has(params.callId) &&
      !job.output.some((item) => item.call_id === params.callId))
    if (!next) return
    const p = next.params
    const item = session.normalized.tools.toClient({ type: 'function_call', id: `fc_${randomUUID().replaceAll('-', '')}`,
      call_id: p.callId, name: p.tool, ...(p.namespace ? { namespace: p.namespace } : {}), arguments: JSON.stringify(p.arguments) })
    this.outputItem(session, item)
    session.expected = new Set([p.callId]); this.complete(session)
  }
  serverRequest(message) {
    const p = message.params, session = this.byThread.get(p?.threadId)
    if (message.method === 'item/tool/call' && session && !session.failure &&
      session.normalized.tools.binding(p.namespace, p.tool) && (!session.turnId || session.turnId === p.turnId)) {
      session.turnId ||= p.turnId
      session.job?.touch()
      session.pending.set(p.callId, message); this.wake(session); this.publishPendingTool(session); return
    }
    // No shell/approval/credential refresh supplied by an untrusted API caller.
    void this.rpc.reject(message.id).catch(() => {})
  }
  notification({ method, params: p }) {
    if (method === 'account/rateLimits/updated' && p?.rateLimits) {
      const update = quotaView(p)
      const receivedAt = Date.now()
      const previous = this.cachedQuota
      const limits = new Map(previous?.rate_limits.map((row) => [row.limit_id || 'codex', row]))
      for (const row of update.rate_limits) {
        const key = row.limit_id || 'codex'
        const prior = limits.get(key)
        const merged = { ...prior, ...Object.fromEntries(Object.entries(row).filter(([, value]) => value != null)) }
        const five = [merged.primary, merged.secondary].find(w => w?.window_minutes === 300)
        const updated = [row.primary, row.secondary].some(w => Number.isFinite(w?.used_percent) &&
          (!five || w.window_minutes === 300))
        merged.observed_at = updated ? receivedAt : prior?.observed_at ?? 0
        limits.set(key, merged)
      }
      this.cachedQuota = { ...previous, rate_limits: [...limits.values()], observed_at: Date.now() }
      this.publishAccountSnapshot(this.cachedQuota)
      return
    }
    if (method === 'account/updated') {
      if (p?.authMode == null) this.cachedQuota = null
      if (this.cachedQuota || p?.planType) {
        this.cachedQuota = {
          ...this.cachedQuota,
          rate_limits: this.cachedQuota?.rate_limits || [],
          plan_type: p?.planType ?? this.cachedQuota?.plan_type ?? null,
        }
      }
      this.publishAccountSnapshot(this.cachedQuota)
      return
    }
    const session = this.byThread.get(p?.threadId)
    if (!session) return
    const job = session.job && !session.job.settled ? session.job : null
    const turnId = p.turnId || p.turn?.id
    const compact = session.replayCompaction
    if (compact) {
      if (method === 'turn/started' && !compact.turnId) {
        compact.turnId = session.turnId = p.turn.id
        session.running = true
        if (session.failure) this.interrupt(session)
      }
      if (!turnId || turnId !== compact.turnId) return
      job?.touch()
      if (method === 'item/completed' && p.item?.type === 'contextCompaction') compact.installed = true
      if (method === 'rawResponse/completed' && job && !session.rawResponses.has(p.responseId)) {
        session.rawResponses.add(p.responseId)
        job.cache.compact_tokens += p.usage?.inputTokens || 0
        job.usage = addUsage(job.usage, usageView(p.usage))
      }
      if (method === 'error' && !p.willRetry) compact.error = turnFailure(p.error)
      if (method === 'turn/completed') {
        if (p.turn.status === 'failed' || p.turn.status === 'interrupted') compact.error ||= turnFailure(p.turn.error)
        compact.completed = true
        session.running = false
        this.wake(session)
        this.scheduleExpiry(session)
      }
      return
    }
    // History injection also emits raw items with its own internal turn ID.
    // RPC completion does not drain those notifications. Only the confirmed
    // active turn may produce output or change its completion state.
    if (method !== 'turn/started' && turnId && turnId !== session.turnId) return
    if (['rawResponseItem/completed', 'rawResponse/completed', 'item/agentMessage/delta',
      'item/reasoning/summaryTextDelta'].includes(method) &&
      (!session.acceptRaw || !session.turnId || turnId !== session.turnId)) return
    if (session.rebasing) {
      if (method === 'turn/completed') { session.running = false; this.wake(session) }
      return
    }
    if (session.failure) {
      if (method === 'turn/started') { session.turnId = p.turn.id; session.running = true; this.interrupt(session) }
      if (method === 'turn/completed') { session.running = false; this.wake(session); this.scheduleExpiry(session) }
      return
    }
    // Activity from this turn extends the idle deadline, never the hard cap.
    // Injected history and notifications from another turn cannot keep it alive.
    if (job && turnId === session.turnId && ['rawResponseItem/completed', 'rawResponse/completed',
      'item/started', 'item/completed', 'item/agentMessage/delta', 'item/reasoning/summaryTextDelta',
      'item/reasoning/textDelta', 'item/reasoning/summaryPartAdded', 'item/plan/delta',
      'item/mcpToolCall/progress'].includes(method))
      job.touch()
    if (method === 'turn/started') { session.turnId = p.turn.id; session.running = true; return }
    if (method === 'rawResponseItem/completed') {
      if (!session.acceptRaw || p.item?.type === 'message' && p.item.role !== 'assistant') return
      // Official inputs and internally executed tool results are not model
      // output for the external caller and must never enter its history cache.
      if (!['message', 'reasoning', 'function_call', 'custom_tool_call', 'web_search_call', 'image_generation_call'].includes(p.item?.type)) return
      if (p.item.id && session.rawItems.has(p.item.id)) return
      if (p.item?.call_id && (session.announced.has(p.item.call_id) ||
        job?.output.some((item) => item.call_id === p.item.call_id) ||
        session.carried.output.some((item) => item.call_id === p.item.call_id))) return
      if (p.item.id) session.rawItems.add(p.item.id)
      if (job) job.awaitingRaw = true
      else session.carried.awaitingRaw = true
      // Calls handled by official built-in tools stay inside the official turn.
      // Only registered dynamic tools are delegated to the external API caller.
      if (p.item?.type === 'function_call' && !session.normalized.tools.binding(p.item.namespace, p.item.name)) return
      if (p.item?.type === 'custom_tool_call') return // official code-mode exec, not an external tool declaration
      const item = session.normalized.tools.toClient(p.item)
      if (job) this.outputItem(session, item)
      else {
        const bytes = Buffer.byteLength(JSON.stringify(item))
        session.carried.bytes = (session.carried.bytes || 0) + bytes
        if (session.carried.bytes > 16 * 1024 * 1024) {
          session.failure = codexError('codex_history_capacity', '等待工具期间的官方输出超过本地缓存上限', 413)
          this.interrupt(session); this.scheduleExpiry(session); return
        }
        session.carried.output.push(item)
      }
    } else if (method === 'item/agentMessage/delta' && job) {
      const index = this.addItem(session, { type: 'message', id: p.itemId, role: 'assistant', content: [] })
      if (!job.parts.has(p.itemId)) {
        job.parts.add(p.itemId)
        this.emit(session, { type: 'response.content_part.added', item_id: p.itemId, output_index: index, content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] } })
      }
      this.emit(session, { type: 'response.output_text.delta', item_id: p.itemId,
        output_index: index, content_index: 0, delta: p.delta })
    } else if (method === 'item/reasoning/summaryTextDelta' && job) {
      this.emit(session, { type: 'response.reasoning_summary_text.delta', item_id: p.itemId,
        output_index: this.index(job, p.itemId), summary_index: p.summaryIndex, delta: p.delta })
    } else if (method === 'rawResponse/completed') {
      if (session.rawResponses.has(p.responseId)) return
      session.rawResponses.add(p.responseId)
      const usage = usageView(p.usage)
      session.lastUpstreamResponseId = p.responseId
      if (!job) { session.carried.usage = addUsage(session.carried.usage, usage); session.carried.awaitingRaw = false; return }
      job.awaitingRaw = false
      job.usage = addUsage(job.usage, usage)
      job.upstreamResponseId = p.responseId
      const expected = job.output.filter((item) => ['function_call', 'custom_tool_call'].includes(item.type) &&
        session.normalized.tools.clientBinding(item) && !session.announced.has(item.call_id))
      if (expected.length) {
        session.expected = new Set(expected.map((item) => item.call_id)); this.complete(session)
      } else this.publishPendingTool(session)
    } else if (method === 'turn/completed') {
      session.running = false; this.wake(session)
      if (p.turn.status === 'failed' || p.turn.status === 'interrupted') {
        const error = turnFailure(p.turn.error)
        session.failure = error; job?.reject(error)
      } else if (job && !job.settled) {
        if (!job.upstreamResponseId) job.reject(codexError('codex_incomplete', '官方客户端没有返回完整模型响应'))
        else this.complete(session)
      }
      this.scheduleExpiry(session)
    } else if (method === 'error' && !p.willRetry) {
      const error = turnFailure(p.error)
      const abandoned = !session.busy && !session.failure
      session.failure = error; job?.reject(error); this.wake(session)
      if (abandoned) {
        this.interrupt(session)
        this.scheduleExpiry(session)
      }
    }
  }
  complete(session) {
    const job = session.job
    if (!job || job.settled) return
    const response = { id: job.responseId, object: 'response', status: 'completed', model: session.normalized.model,
      output: job.output, usage: job.usage || emptyUsage(), upstream_response_id: job.upstreamResponseId }
    try { this.appendHistory(session, job.output) } catch (error) {
      session.failure = error; job.reject(error); this.interrupt(session); return
    }
    session.lastResponseId = job.responseId; this.responses.set(job.responseId, session)
    for (const item of job.output) if (item.call_id) session.announced.add(item.call_id)
    // Older IDs cannot be continued after another segment, and need not consume memory.
    for (const [id, mapped] of this.responses) if (mapped === session && id !== job.responseId) this.responses.delete(id)
    this.emit(session, { type: 'response.completed', response }); job.settled = true
    if (job.cache.thread === 'reuse') session.reuses = (session.reuses || 0) + 1
    job.cache.retention_ms = this.retentionMs(session)
    void job.chain.then(() => job.resolve({ response_id: job.responseId, cache: job.cache }), job.reject)
  }
}
