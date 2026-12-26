import { dispatchBody, dispatchQuota, rushEnabled } from '../pool/codex-dispatch.mjs'
/**
 * Codex hop from handle-protocol. Claude convert/pool/CRS never runs here.
 */
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { contextEstimate, stickyDelay, replayClass, observeReplay } from '../pool/codex-cache-policy.mjs'
import { residentMessageSchedule } from '../pool/resident-account-policy.mjs'
import { accountFailureKind, reauthorizationProtectionUntil } from '../pool/account-health-policy.mjs'
import { observeAccountFailure } from '../admin/account-health-monitor.mjs'
import { ACCOUNT_TEST_PREEMPTED, isManualPelican } from '../admin/account-test-control.mjs'
import { usesOfficialNativeCodex } from '../transport/codex-native-mode.mjs'
import { nativeQuotaFresh, queryOpenaiQuota, persistNativeQuotaResult, readNativeAccountSnapshot } from '../oauth/openai-quota.mjs'
import { callNativeAccount } from '../transport/codex-native-account.mjs'
import { getVm, listVms, persistCodexUsage, summarizeVm, syncCodexQuotaSchedule } from '../vm/vm-registry.mjs'
import { isValidVmId } from '../vm/vm-file.mjs'
import { isCodexProtocolAllowed, isCodexVm, normalizeCodexRouting } from './codex-route.mjs'
import { keyAllowsVm, keyScopeFromRequest, vmPoolDenial } from '../admin/key-scope.mjs'
import { ownerScopeFromRequest, vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import { normalizeOpenAIQuotaPolicy } from '../pool/openai-quota-policy.mjs'
import { restrictCodexClient } from './codex-restriction.mjs'
import { prepareAstraMedia } from './astra-media.mjs'
import {
  responsesSseToChatChunk,
  responsesSseToAnthropicEvents,
  createAnthropicSseState,
  createResponsesSseEventNamer,
  assembleCodexBodyFromSse,
  codexBodyToAnthropicMessage,
  isToolArgumentsError,
  toCodexResponses,
} from './codex-convert.mjs'
import {
  extraFromCodexHeaders,
  codexCreditsFromHeaders,
  codexQuotaPark,
  CODEX_DEFAULT_PARK_MS,
} from './codex-usage.mjs'
import { extractOpenaiUsage, openaiAnthropicUsageFromExtract, disjointOpenaiUsage } from './openai-usage.mjs'
import { streamCodexKernel } from '../transport/codex-kernel-client.mjs'
import {
  codexKernelRequestOptions,
  ensureCodexKernel,
  writeCodexKernelConfig,
} from '../transport/codex-kernel-supervisor.mjs'
import { isLocalEgressProxy } from '../vm/egress.mjs'
import { vmNodeId } from '../cluster/placement.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'
import { readCodexAccounts } from '../vm/codex-slot.mjs'
import { scopeAccountFromVm } from './jev-intercept.mjs'
import { CODEX_IMAGE_EDITS_URL, CODEX_IMAGE_GENERATIONS_URL, CODEX_SEARCH_URL } from './codex-models.mjs'
import { codexAccountStatus, orderCodexSessionSlots, codexSlotAllowsModel, isCodexFailoverError, isCodexSlotReady, isCodexSlotParked } from '../pool/codex-slot-pool.mjs'
import {
  openAIRuntimeSignals,
  holdOpenAIAccount,
  reportOpenAIAttempt,
  tryAcquireOpenAISlot,
  waitForOpenAICapacity,
  wakeOpenAIWaiter,
} from '../pool/openai-account-runtime.mjs'
import { CLIENT_POOL_BUSY_MESSAGE, CLIENT_POOL_UNAVAILABLE_MESSAGE, ErrorCode } from '../core/errors.mjs'
import { applyOpenaiWashLog } from './openai-wash.mjs'
import { canonicalImageToolModel, imageGenerationTools } from './image-tool-models.mjs'
import { isImageToolModelEnabled, isGptModelEnabled } from './gpt-model-policy.mjs'
import { sessionIdForLog } from './log-fields.mjs'
import { redactHeaders } from '../admin/request-log.mjs'
import {
  extractCallerSession,
  extractFirstUserIdentity,
  firstUserIdentityText,
  outboundSessionMode,
  resolveOutboundSessionId,
} from '../identity/identity-rewrite.mjs'
import { clientIp } from '../pool/sticky-router.mjs'
import { rememberCodexResponse, resolveCodexResponse, rememberToolTurn, resolveToolTurn, canReplayToolHistory, borrowedThread } from '../pool/codex-response-routes.mjs'

// Official Codex client headers for ChatGPT Responses. Auth is attached by the kernel.
const CODEX_KERNEL_HEADER_ALLOWLIST = Object.freeze([
  'originator',
  'openai-beta',
  'session-id',
  'thread-id',
  'x-client-request-id',
  'x-codex-beta-features',
  'x-codex-installation-id',
  'x-codex-parent-thread-id',
  'x-codex-turn-metadata',
  'x-codex-turn-state',
  'x-codex-window-id',
  'x-openai-internal-codex-responses-lite',
  'x-openai-memgen-request',
  'x-openai-subagent',
])

function headerString(headers, name) {
  const value = headers?.[name]
  return typeof value === 'string' && value.trim() ? value : ''
}

function codexKernelHeaders(reqHeaders = {}, body = {}, session = null) {
  const headers = {}
  for (const name of CODEX_KERNEL_HEADER_ALLOWLIST) {
    const value = headerString(reqHeaders, name)
    if (value) headers[name] = value
  }
  if (typeof session?.session_id === 'string' && session.session_id) {
    headers['session-id'] = session.session_id
  }
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  if (model) {
    const tier = typeof body?.service_tier === 'string' ? body.service_tier.trim().toLowerCase() : ''
    headers['x-codex-routing-hint'] =
      tier && tier !== 'default' && tier !== 'standard' && tier !== 'auto'
        ? `model=${model};tier=${tier}`
        : `model=${model}`
  }
  return headers
}

function sessionFrom(req, body) {
  const headers = req.headers || {}
  return {
    session_id:
      headers['x-session-id'] ||
      headers['session-id'] ||
      headers['x-conversation-id'] ||
      body?.conversation_id ||
      body?.session_id ||
      null,
    previous_response_id: body?.previous_response_id || null,
  }
}

/** Session seed identity: first non-empty input item, first non-reminder block (firstUserIdentityText). */
function firstUserIdentityFromCodex(body = {}) {
  if (typeof body?.input === 'string') return body.input
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      const texts =
        typeof item === 'string'
          ? [item]
          : typeof item?.content === 'string'
            ? [item.content]
            : Array.isArray(item?.content)
              ? item.content.map((part) =>
                  typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '',
                )
              : []
      const text = firstUserIdentityText(texts).trim()
      if (text) return text
    }
  }
  return extractFirstUserIdentity(body?.messages) || String(body?.prompt || '')
}

/** Retries on the same slot are bounded. Distinct slots are bounded by the pool itself. */
export function codexFailoverBudget(routing = {}) {
  const failover = routing?.failover || {}
  const sameRetries = Number(failover.max_same_account_retries)
  return {
    maxSameAccountRetries: Number.isFinite(sameRetries) && sameRetries >= 0 ? Math.min(16, Math.floor(sameRetries)) : 3,
  }
}

/** Same-account retries are only useful for transient failures; auth and quota errors switch seats. */
export function isRetryableSameCodexAccount(
  result,
  { headersSent = false, conversionError = null, signal = null, accountTestingEnabled = true } = {},
) {
  if (!result || result.ok === true || result.committed === true || headersSent || conversionError) return false
  if (signal?.aborted) return false
  if (accountTestingEnabled && accountFailureKind(result) === 'overloaded') return false
  const status = Number(result.status) || 0
  const code = String(result.body?.error?.code || result.error_code || '')
  const message = String(result.body?.error?.message || result.error || '')
  if (
    /content_policy|refusal|usage_policy|guard|tool_arguments_mismatch|upstream_protocol_error/i.test(
      `${code} ${message}`,
    )
  )
    return false
  if (result.transportError === true || status === 0) return true
  if (status === 408) return true
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return (
      code === '' || /server_error|provider_error|upstream_error|overloaded_error|internal_error|transport/i.test(code)
    )
  }
  return false
}

function applyCodexRebuildBody(body, sessionId, mode) {
  const out = { ...body }
  if (mode !== 'rebuild') return out
  out.prompt_cache_key = sessionId
  delete out.conversation_id
  delete out.session_id
  return out
}

function pinnedVmId(req) {
  const pinVmRaw = String(req?.headers?.['x-kin-vm'] || '').trim()
  if (req?.apiKeyKind !== 'master') return null
  return isValidVmId(pinVmRaw) ? pinVmRaw : null
}

/** Apply newer local quota observations between scheduled synchronizations. */
function syncLatestNativeQuota(projectRoot, vm, policy) {
  if (!usesOfficialNativeCodex(vm)) return vm
  try {
    const snapshot = readNativeAccountSnapshot(projectRoot, vm.id)
    if (Number.isFinite(snapshot?.observed_at) && snapshot.observed_at >= (vm.client_account?.quota_observed_at || 0)) {
      if (persistNativeQuotaResult(projectRoot, vm.id, snapshot, policy)) return getVm(projectRoot, vm.id) || vm
    }
  } catch (error) {
    console.warn('[codex-quota] local snapshot sync failed', { vm_id: vm.id, code: error.code || error.name })
  }
  return vm
}

/**
 * Current OpenAI candidates, re-read on every admission. A busy home keeps
 * its pin; only a home that left the pool for good releases the session.
 * Deltas can only run where the response lives. Self-contained tool history
 * can instead use the CLI's fresh-thread replay when that account is blocked.
 */
export function pickCodexCandidates(
  projectRoot,
  req,
  { stickyRouter = null, sessions = null, body = null, excluded = null, routing = {}, ownerScope = null, contextTokens = 0, replayKey = null, queue = false, continuation = null } = {},
) {
  const pin = pinnedVmId(req)
  const responseRoute = continuation?.response || resolveCodexResponse(projectRoot, req, body?.previous_response_id)
  if (pin && responseRoute && pin !== responseRoute.vmId)
    return { error: 'response_not_portable', ids: [], boundVmId: responseRoute.vmId }
  const owner = ownerScope || ownerScopeFromRequest(req)
  const model = body?.model || null
  const routingPolicy = normalizeCodexRouting(routing.codex || routing).quota
  const scope = keyScopeFromRequest(req)
  const poolDenial = vmPoolDenial(scope)
  if (poolDenial) return { error: 'vm_pool_unavailable', message: poolDenial.message, ids: [], candidates: [] }
  if (scope.group_type === 'anthropic') return { error: 'key_group_mismatch', ids: [], candidates: [] }
  if (pin) {
    let vm = getVm(projectRoot, pin)
    if (!vm || !isCodexVm(vm)) return { error: 'platform_mismatch', pin, ids: [] }
    if (!keyAllowsVm(scope, vm)) return { error: 'key_group_mismatch', pin, ids: [] }
    if (!codexSlotAllowsModel(vm, model)) return { error: 'model_not_allowed', pin, ids: [] }
    const manualPelican = isManualPelican(req, pin)
    const protectionUntil = reauthorizationProtectionUntil(vm)
    if (!manualPelican && protectionUntil > Date.now())
      return { error: 'reauthorization_cooldown', pin, ids: [], retryAt: protectionUntil }
    vm = syncLatestNativeQuota(projectRoot, vm, routingPolicy)
    if (req.apiKeyKind === 'master' && req.headers?.['x-kin-scheduled-message'] === '1') {
      const summary = summarizeVm(vm, projectRoot, routing)
      const now = Date.now()
      if (!residentMessageSchedule(summary)?.enabled || !isCodexSlotReady(summary, now, { scheduledMessage: true }))
        return { error: 'no_codex_vm', pin, ids: [] }
      if (isCodexSlotParked(summary, now, routingPolicy))
        return { error: 'quota_exhausted', pin, ids: [] }
    }
    const ordered = orderCodexSessionSlots([vm], {
      pin,
      manualPelican,
      excluded,
      quotaPolicy: routingPolicy,
    })
    return { ...ordered, pin, sticky: false, sessionKey: null, stickyKeys: [], responseRoute }
  }
  for (const item of listVms(projectRoot, { codex: { quota: routingPolicy } })) {
    if (!isCodexVm(item)) continue
    const vm = syncLatestNativeQuota(projectRoot, getVm(projectRoot, item.id) || item, routingPolicy)
    syncCodexQuotaSchedule(projectRoot, vm, {
      policy: routingPolicy,
    })
  }
  const stickyKeys = stickyRouter?.collectPoolKeys?.(req, body || {}, { platform: 'openai' }) || []
  const sessionKey = stickyRouter?.extractPoolKey?.(req, body || {}, { platform: 'openai' }) || stickyKeys[0] || null
  const toolRoute = continuation?.tool || resolveToolTurn(projectRoot, req, sessionKey, body, responseRoute)
  const replayable = !!toolRoute && (!body?.previous_response_id || !!responseRoute) &&
    canReplayToolHistory(body, toolRoute)
  const sticky = sessionKey ? stickyRouter?.resolve?.(sessionKey) : null
  const vms = listVms(projectRoot, { codex: { quota: routingPolicy } }).filter(
    (vm) => {
      if (!vmMatchesOwnerScope(vm, owner) || !keyAllowsVm(scope, vm)) return false
      const target = toolRoute?.model
      return !target || (isGptModelEnabled(target) && codexSlotAllowsModel(vm, target))
    },
  )
  // A true delta is tied to its origin. Full tool history prefers its live thread,
  // but an unavailable/excluded origin must not shrink the eligible pool to zero.
  const pinnedRoute = responseRoute || toolRoute || (body?.previous_response_id && sticky)
  if (continuation && pinnedRoute && !continuation.response && !continuation.tool) {
    // Retain route metadata only for this pending request. Recheck account authorization
    // each round, even if the shared response/turn index expires while waiting.
    continuation.response = responseRoute || (!toolRoute ? pinnedRoute : null)
    continuation.tool = toolRoute
  }
  if (scope.vm_pool_id && vms.length === 0 && !pinnedRoute) {
    return { error: 'vm_pool_unavailable', message: '账号池没有可调度的 GPT 槽位', ids: [], candidates: [] }
  }
  const order = (pool, home, warmThread = null) => orderCodexSessionSlots(pool, {
    contextTokens, replayKey, warmThread,
    boundVmId: home?.vmId || null,
    sessionKey, sessionLimit: sessions, model, excluded, quotaPolicy: routingPolicy,
  })
  if (pinnedRoute) {
    const scoped = vms.filter(vm => vm.id === pinnedRoute.vmId)
    const origin = order(scoped, pinnedRoute)
    if ((origin.home && !origin.error) || !replayable) {
      const canWait = queue && scoped.length && (WAITABLE_POOL_STATES.has(origin.error) || origin.error === 'candidates_exhausted')
      if (origin.error && origin.error !== 'capacity_unavailable' && !canWait)
        return { error: 'response_not_portable', ids: [], sessionKey, stickyKeys, boundVmId: pinnedRoute.vmId }
      return { ...origin, sessionKey, stickyKeys, responseRoute: pinnedRoute, toolRoute, bound: pinnedRoute, replayable }
    }
  }
  const bound = sticky
  const warmThread = bound?.sessionId && sessionKey
    ? vm => borrowedThread(projectRoot, req, sessionKey, bound, vm.id, model)
    : null
  const ordered = order(vms, bound, warmThread)
  // A resting home migrates the conversation like a gone one: the next slot rebinds it.
  const boundLeft = ordered.boundState === 'gone' || ordered.boundState === 'resting'
  // Keep the old binding until a replacement actually delivers. A response delta cannot move.
  const previous = boundLeft && vms.find(vm => vm.id === bound?.vmId)
  const moveReason = !boundLeft ? null : ordered.boundState === 'resting' ? 'resting' :
    previous?.maintenance ? 'maintenance' : previous ? codexAccountStatus(previous, Date.now(), routingPolicy) : 'unavailable'
  return { ...ordered, sessionKey, stickyKeys, toolRoute, bound, moveReason, rebuildToolHistory: replayable }
}

function ingestCodexHop(projectRoot, vmId, result, now = Date.now(), policy = null) {
  const headers = result?.headers || {}
  const extra = extraFromCodexHeaders(headers, now)
  let limitedUntil = null
  let quotaExceeded = false
  if (
    (Number(result?.status) === 429 && result?.body?.error?.code !== 'native_busy') ||
    (isCodexFailoverError(result) && /usage_limit_reached/.test(String(result?.body?.error?.code || '')))
  ) {
    const park = extra ? codexQuotaPark(extra, now) : { limited: true, until: now + CODEX_DEFAULT_PARK_MS }
    const retrySeconds = Number(headers['retry-after'])
    const retryUntil = Number.isFinite(retrySeconds) && retrySeconds > 0 && retrySeconds <= 604800
      ? now + retrySeconds * 1000 : 0
    limitedUntil = Math.max(park.until || now + CODEX_DEFAULT_PARK_MS, retryUntil)
    quotaExceeded = String(result?.body?.error?.code || result?.error_code || '') === 'usage_limit_reached'
  }
  if (!extra && !limitedUntil && !codexCreditsFromHeaders(headers, now)) return null
  return persistCodexUsage(projectRoot, vmId, { headers, extra, limitedUntil, quotaExceeded, now, policy })
}

function execFor(projectRoot, vm) {
  return {
    projectRoot,
    vmId: vm.id,
    homeDir: path.join(projectRoot, 'vms', vm.id, 'cli-home'),
    vm,
  }
}

export function isRetryableCodexTransport(result) {
  if (!result || result.ok === true) return false
  if (result.committed === true) return false
  const code = String(result.body?.error?.code || result.error_code || '')
  const msg = String(result.body?.error?.message || result.error || '')
  const status = Number(result.status) || 0
  if (result.transportError === true) return true
  if (status === 0) return true
  if (status === 502 && /upstream_transport|worker_transport|transport/i.test(`${code} ${msg}`)) return true
  return /upstream_transport|worker_transport_error/i.test(code)
}

/**
 * Short process-local hold for an account that just failed upstream. This is
 * not the operator scheduling switch: it expires by itself and keeps the next
 * request from spending another turn on the same dead 401 / rate-limited
 * account. Committed streams and request-shaped errors are never parked.
 */
export function codexFailureHold(result, now = Date.now()) {
  if (!result || result.ok === true || result.committed === true) return null
  const status = Number(result.status) || 0
  const code = String(result.body?.error?.code || result.error_code || '')
  const message = String(result.body?.error?.message || result.error || '')
  if (code === 'native_busy') return null
  if (status === 400 || status === 422) return null
  if (
    /content_policy|refusal|usage_policy|guard|tool_arguments_mismatch|upstream_protocol_error/i.test(
      `${code} ${message}`,
    )
  )
    return null
  if (status === 401) return { until: now + 5 * 60_000, reason: 'oauth_401' }
  if (status === 403) return { until: now + 5 * 60_000, reason: 'permission_denied' }
  if (status === 429) return { until: now + 60_000, reason: 'rate_limited' }
  if (status === 408 || status >= 500) return { until: now + 30_000, reason: 'upstream_5xx' }
  if (result.transportError === true || status === 0) return { until: now + 30_000, reason: 'transport_error' }
  return null
}

/** Idle SOCKS / first hop 502 is retryable only before any SSE byte is committed. */
/** `response.service_tier` from a Responses SSE data line, if present. */
export function serviceTierFromSseLine(line) {
  if (typeof line !== 'string' || !line.startsWith('data:') || !line.includes('service_tier')) return null
  try {
    const ev = JSON.parse(line.slice(5).trim())
    const tier = ev?.response?.service_tier ?? ev?.service_tier
    return typeof tier === 'string' && tier ? tier : null
  } catch {
    return null
  }
}

/** Responses `usage` object from one SSE data line, if it carries token counts. */
export function usageFromSseLine(line) {
  if (typeof line !== 'string' || !line.startsWith('data:') || !line.includes('usage')) return null
  try {
    const ev = JSON.parse(line.slice(5).trim())
    const usage = ev?.response?.usage || ev?.usage
    return usage && typeof usage === 'object' ? usage : null
  } catch {
    return null
  }
}

/** `tool_usage.image_gen` from a terminal Responses frame (official `response.tool_usage`). */
export function imageGenUsageFromSseLine(line) {
  if (typeof line !== 'string' || !line.startsWith('data:') || !line.includes('tool_usage')) return null
  try {
    const ev = JSON.parse(line.slice(5).trim())
    if (ev?.type !== 'response.completed' && ev?.type !== 'response.incomplete') return null
    const usage = ev.response?.tool_usage?.image_gen
    return usage && typeof usage === 'object' ? usage : null
  } catch {
    return null
  }
}

/** A known image model the GPT policy disabled is refused before any slot is picked. */
function disabledImageTool(body, logBag) {
  for (const tool of imageGenerationTools(body)) {
    const model = typeof tool.model === 'string' ? tool.model.trim() : ''
    if (!model) continue
    logBag.image_model = canonicalImageToolModel(model) || model
    if (isImageToolModelEnabled(model) === false) return model
  }
  return null
}

function usageTokens(usage) {
  const extracted = extractOpenaiUsage(usage)
  if (!extracted) return 0
  return (
    (extracted.input_tokens || 0) +
    (extracted.output_tokens || 0) +
    (extracted.cached_tokens || 0) +
    (extracted.cache_write_tokens || 0)
  )
}

function preferUsage(left, right) {
  if (usageTokens(right) > usageTokens(left)) return right
  return left || right || null
}

const WAIT_TIMEOUT_MIN_MS = 1000
const WAIT_TIMEOUT_MAX_MS = 120000
const DEFAULT_WAIT_TIMEOUT_MS = 30000

/** Same knob and clamp as the Claude pool's fallback wait. */
function codexWaitTimeoutMs(routing) {
  const n = Number(routing?.pool?.fallback_wait_timeout_ms)
  if (!Number.isFinite(n)) return DEFAULT_WAIT_TIMEOUT_MS
  return Math.min(WAIT_TIMEOUT_MAX_MS, Math.max(WAIT_TIMEOUT_MIN_MS, n))
}

function clientGoneSignal(req, res, testSignal) {
  const controller = new AbortController()
  const signal = testSignal ? AbortSignal.any([controller.signal, testSignal]) : controller.signal
  const onGone = () => controller.abort()
  if (req?.aborted || res?.destroyed || res?.writableEnded) onGone()
  req?.once?.('aborted', onGone)
  res?.once?.('close', onGone)
  return {
    signal,
    cancel: onGone,
    onPreempt: () => controller.abort(ACCOUNT_TEST_PREEMPTED),
    checkPreemption() {
      if (signal.reason === ACCOUNT_TEST_PREEMPTED) throw signal.reason
    },
    settle() {
      req?.off?.('aborted', onGone)
      res?.off?.('close', onGone)
    },
  }
}

function finishPreemptedRequest(res, json, logBag, protocol) {
  const error = ACCOUNT_TEST_PREEMPTED
  logBag.final_state = 'cancelled'
  logBag.error_code = error.code
  logBag.error_message = error.message
  if (res.destroyed || res.writableEnded) return
  if (!res.headersSent) return json(res, 409, { error })
  if (protocol === 'openai.chat' || protocol === 'openai.completions')
    return res.end('data: ' + JSON.stringify({ error }) + '\n\ndata: [DONE]\n\n')
  return res.end('event: error\ndata: ' + JSON.stringify({ type: 'error', error }) + '\n\n')
}

// Do not hold an account lease while parked. Periodic checks cover changes made
// outside this process, missed notifications, and quota / cooldown deadlines.
const WAITABLE_POOL_STATES = new Set(['quota_exhausted', 'no_codex_vm', 'pool_resting', 'capacity_unavailable'])
const CAPACITY_RECHECK_MS = 15000

async function parkForAccount(opts, signal, home, retryAt) {
  const start = Date.now()
  const until = Math.min(start + CAPACITY_RECHECK_MS, retryAt > start ? retryAt : Infinity,
    home ? opts.homeDeadline : Infinity)
  let waited
  try {
    waited = await waitForOpenAICapacity({ deadline: until, signal, home })
  } catch (error) {
    if (error.code !== 'pool_wait_queue_full') throw error
    // Keep the notification queue bounded. An overflow request polls instead
    // of dropping an already authenticated business request.
    await delay(Math.max(1, until - Date.now()), undefined, { signal, ref: false }).catch(err => {
      if (!signal.aborted) throw err
    })
  }
  opts.waitMs += Date.now() - start
  opts.waited = true
  if (!signal.aborted) opts.heartbeat?.()
  return !!waited?.woken
}

/**
 * Admission = fresh candidates + one synchronous seat claim. Candidates are
 * re-read every round, so a seat taken while another request awaited kernel
 * init is never double-sold. All full: FIFO wait for a release or the RPM
 * window. Only auxiliary and explicitly pinned requests use a finite deadline.
 */
async function admitCodexCandidate(projectRoot, req, opts, { deadline, signal, onPreempt, testPriority = 0 }) {
  let woken = false
  for (;;) {
    if (signal.aborted) {
      if (woken) wakeOpenAIWaiter()
      return { picked: { error: 'client_cancelled', ids: [] } }
    }
    if (opts.waited && opts.refreshAdmission) {
      const live = opts.refreshAdmission()
      if (!live) return { picked: { error: 'access_changed', ids: [] } }
      opts.ownerScope = live.ownerScope
      opts.routing = live.routing
    }
    const picked = pickCodexCandidates(projectRoot, req, opts)
    const livePolicy = normalizeCodexRouting(opts.routing?.codex || opts.routing).quota
    if (picked.error && picked.error !== 'capacity_unavailable') {
      if (!opts.queue || !(WAITABLE_POOL_STATES.has(picked.error) ||
          (opts.rateLimited && picked.error === 'candidates_exhausted'))) return { picked }
      woken = await parkForAccount(opts, signal, null, picked.retryAt)
      opts.excluded.clear()
      continue
    }
    let unavailable = false
    if (opts.moveFrom !== picked.bound?.vmId) {
      opts.moveFrom = picked.bound?.vmId
      opts.moveReason = null
      opts.borrowReason = null
    }
    // Wait only for a temporarily busy home, without claiming another seat.
    if (picked.home && !testPriority && opts.homeDeadline > deadline) deadline = opts.homeDeadline
    const preferWait = picked.responseRoute || picked.rushFirst === picked.rushHome
    const waitHome = preferWait && picked.home && !testPriority && picked.candidates?.[0]?.id !== picked.home &&
      !opts.excluded.has(picked.home) && Date.now() < opts.homeDeadline ? picked.home : null
    for (const candidate of waitHome ? [] : (picked.candidates || [])) {
      const lease = tryAcquireOpenAISlot(candidate.id, {
        concurrency: candidate.concurrency,
        proxyId: candidate.proxyId,
        maxRpm: candidate.maxRpm,
        quotaPolicy: livePolicy,
        test: !!pinnedVmId(req),
        testPriority,
        onPreempt,
      })
      if (!lease) continue
      // Hold the seat across the RPC, then re-read account state before dispatch.
      let admitted = false
      try {
        const vm = getVm(projectRoot, candidate.id)
        if (!vm) {
          if (candidate.id === picked.home) opts.moveReason = 'unavailable'
          opts.excluded.add(candidate.id)
          continue
        }
        if (usesOfficialNativeCodex(vm)) {
          const manualPelican = isManualPelican(req, picked.pin)
          const near = vm.codex?.extra?.codex_5h_used_percent >= dispatchQuota(vm, livePolicy).limit_5h * 100 - 5
          if (!manualPelican && (!nativeQuotaFresh(vm) || near)) {
            const refreshed = await (opts.refreshQuota || queryOpenaiQuota)({ projectRoot, vmId: vm.id,
              policy: livePolicy, allowFetch: true, force: true })
            if (!refreshed.ok) {
              if (vm.id === picked.home) opts.borrowReason = 'quota_refresh_failed'
              unavailable = true
              opts.excluded.add(vm.id)
              continue
            }
          }
          const latest = syncLatestNativeQuota(projectRoot, getVm(projectRoot, vm.id), livePolicy)
          const staleQuota = !manualPelican && !nativeQuotaFresh(latest)
          const busyNearLimit = !manualPelican && latest?.codex?.extra?.codex_5h_used_percent >= dispatchQuota(latest, livePolicy).limit_5h * 100 - 5 &&
            openAIRuntimeSignals(vm.id).inFlight > 1
          if (!usesOfficialNativeCodex(latest) || latest.status !== 'running' || latest.native_handoff_required !== false ||
              latest.browser_login_receipt !== vm.browser_login_receipt || busyNearLimit ||
              (!picked.pin && !isCodexSlotReady(summarizeVm(latest, projectRoot, opts.routing))) ||
              isCodexSlotParked(latest, Date.now(), livePolicy, { manualPelican }) || staleQuota) {
            if (busyNearLimit || staleQuota) unavailable = true
            if (vm.id === picked.home) {
              const status = codexAccountStatus(summarizeVm(latest, projectRoot, opts.routing), Date.now(), livePolicy)
              if (status !== 'normal' || latest.browser_login_receipt !== vm.browser_login_receipt || latest.status !== 'running')
                opts.moveReason = latest.maintenance ? 'maintenance' : status === 'normal' ? 'unavailable' : status
              else opts.borrowReason = staleQuota ? 'stale_quota' : 'busy'
            }
            opts.excluded.add(vm.id)
            continue
          }
        }
        if (signal.aborted) return { picked: { error: 'client_cancelled', ids: [] } }
        admitted = true
        return { picked, vmId: candidate.id, lease }
      } finally {
        if (!admitted) lease.release({ notify: !opts.queue })
      }
    }
    // Quota refresh can invalidate the sole preferred thread *after* selection.
    // Re-enter normal admission once with that slot excluded, before emitting a byte.
    if (picked.replayable && opts.excluded.has(picked.responseRoute.vmId)) continue
    if (picked.candidates?.length && picked.candidates.every(c => opts.excluded.has(c.id)) && !opts.queue)
      return { picked: { error: unavailable ? 'capacity_unavailable' : 'quota_exhausted', ids: [] } }
    if (opts.queue) {
      // Do not pass a missed wakeup back around the same set of sleeping requests.
      woken = await parkForAccount(opts, signal, waitHome, picked.retryAt)
      if (!waitHome) opts.excluded.clear()
      continue
    }
    // A woken waiter that still missed hands the wake to the next in line.
    if (woken) wakeOpenAIWaiter()
    const now = Date.now()
    if (testPriority || now >= deadline) return { picked: { ...picked, error: 'capacity_unavailable', ids: [] } }
    const retryAt = Number(picked.retryAt)
    const sliceDeadline = Number.isFinite(retryAt) && retryAt > now ? Math.min(deadline, retryAt) : deadline
    let waited
    try {
      waited = await waitForOpenAICapacity({ deadline: waitHome ? Math.min(sliceDeadline, opts.homeDeadline) : sliceDeadline,
        home: waitHome, signal })
      if (waitHome) opts.waitMs += Date.now() - now
    } catch (error) {
      if (error?.code === 'pool_wait_queue_full') return { picked: { error: 'pool_wait_queue_full', ids: [] } }
      throw error
    }
    if (waited.aborted) return { picked: { error: 'client_cancelled', ids: [] } }
    woken = !!waited.woken
  }
}

// Observed with gpt-6-astra + Responses Lite, not a documented upstream limit.
// Keep the model gate tight until another Lite model shows the same 128 KiB failure.
// Retry only a failed full-history attempt, keeping the newest reasoning suffix.
export function reasoningHistoryFallback(args, result) {
  if (usesOfficialNativeCodex(args.exec?.vm)) return null
  if (process.env.KIN_CODEX_REASONING_HISTORY_FALLBACK === '0') return null
  const body = args.body
  const error = result?.body?.error || result?.body?.response?.error
  if (result?.ok || result?.committed || result?.transportError || args.signal?.aborted) return null
  if (![500, 502].includes(Number(result?.status)) || error?.code !== 'server_error') return null
  if (body?.model !== 'gpt-6-astra' || body?.reasoning?.context !== 'all_turns' || !Array.isArray(body.input))
    return null
  if (String(args.envelope?.headers?.['x-openai-internal-codex-responses-lite']).toLowerCase() !== 'true') return null
  if (body.previous_response_id || args.envelope?.session?.previous_response_id) return null
  const encrypted = (item) =>
    item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0
  const history = body.input.filter(encrypted)
  const originalBytes = Buffer.byteLength(JSON.stringify(history.map((item) => item.encrypted_content)))
  if (originalBytes <= 128 * 1024) return null
  let retainedBytes = 2
  const keep = new Set()
  for (let i = body.input.length - 1; i >= 0; i--) {
    const item = body.input[i]
    if (!encrypted(item)) continue
    const bytes = Buffer.byteLength(JSON.stringify(item.encrypted_content)) + (keep.size ? 1 : 0)
    if (retainedBytes + bytes > 120 * 1024) break
    retainedBytes += bytes
    keep.add(i)
  }
  if (!keep.size || keep.size === history.length) return null
  const nextBody = { ...body, input: body.input.filter((item, i) => !encrypted(item) || keep.has(i)) }
  return {
    args: { ...args, body: nextBody, envelope: { ...args.envelope, body: nextBody } },
    info: {
      original_array_bytes: originalBytes,
      retained_array_bytes: retainedBytes,
      original_items: history.length,
      retained_items: keep.size,
      omitted_items: history.length - keep.size,
    },
  }
}

/** Keep older, still-running native bridges compatible until their next reload. */
function normalizeCodexContextError(error) {
  if (error?.code !== 'codex_turn_failed' || error.message !== '官方客户端回合失败（contextWindowExceeded）')
    return error
  return {
    ...error,
    code: 'context_length_exceeded',
    type: 'invalid_request_error',
    message: 'The input exceeds the model context window. Compact or shorten the conversation and retry.',
    status: 400,
    param: 'input',
  }
}

export async function runCodexKernelHop({ hop, args = {}, onEvent, onReasoningFallback } = {}) {
  // Responses Lite reuses the outer session across compactions. Only the
  // native thread changes: the router still owns the account and caller scope.
  const { session, headers } = args.envelope || {}
  const raw = headers?.['x-codex-turn-metadata']
  if (session?.input_format === 'openai.responses' && session.session_id &&
      args.body?.model === 'gpt-6.3-astra' && !args.body.previous_response_id &&
      typeof raw === 'string' && raw.length <= 16384 && Array.isArray(args.body.input) &&
      args.body.input.some(item => item?.type === 'agent_message' || (item?.role === 'user' && (!item.type || item.type === 'message')))) {
    let meta
    try { meta = JSON.parse(raw) } catch { /* Malformed optional metadata keeps ordinary routing. */ }
    const compact = meta?.request_kind === 'compaction'
    const index = meta?.window_number
    const windowId = meta?.context_window_id
    // During an in-place rollout, already active windows finish on their original thread.
    const turn = meta?.request_kind === 'turn' && index > 0 && !runCodexKernelHop.legacyWindows?.has(windowId)
    if (Number.isSafeInteger(index) && index >= 0 && (compact || turn) &&
        typeof windowId === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(windowId)) {
      const thread = resolveOutboundSessionId(session.session_id, {
        mode: 'rebuild', epoch: JSON.stringify([meta.request_kind, index, windowId]),
      })
      // A summary must never release a live RPC or ask the caller for another tool result.
      const body = compact ? { ...args.body, tool_choice: 'none' } : args.body
      args = { ...args, body, envelope: { ...args.envelope, body, session: { ...session, session_id: thread } } }
    }
  }
  let emitted = false
  const wrapped = async (line) => {
    if (args.signal?.aborted) return
    emitted = true
    if (!onEvent) return
    if (typeof line === 'string' && line.startsWith('data:') && line.includes('contextWindowExceeded')) {
      try {
        const event = JSON.parse(line.slice(5).trim())
        const target = event.type === 'error' ? event : event.type === 'response.failed' ? event.response : null
        const error = normalizeCodexContextError(target?.error)
        if (target && error !== target.error) {
          target.error = error
          const ending = line.match(/[\r\n]+$/)?.[0] || ''
          line = `data: ${JSON.stringify(event)}${ending}`
        }
      } catch {
        // Leave non-JSON SSE data untouched.
      }
    }
    await onEvent(line)
  }
  let result = await hop({ ...args, onEvent: wrapped })
  if (!args.signal?.aborted && !result?.ok && !emitted && isRetryableCodexTransport(result)) {
    result = { ...(await hop({ ...args, onEvent: wrapped })), transport_retried: true }
  }
  const fallback = !emitted && !result?.transport_retried ? reasoningHistoryFallback(args, result) : null
  if (fallback) {
    if (onReasoningFallback)
      await onReasoningFallback({ originalResult: result, body: fallback.args.body, ...fallback.info })
    if (args.signal?.aborted) return result
    result = {
      ...(await hop({ ...fallback.args, onEvent: wrapped })),
      reasoning_history_retried: true,
      reasoning_history_fallback: fallback.info,
    }
  }
  const error = normalizeCodexContextError(result?.body?.error)
  return error !== result?.body?.error
    ? { ...result, status: 400, body: { ...result.body, error } }
    : result
}

export async function handleCodexProtocol({
  req,
  res,
  protocol,
  ctx,
  inbound,
  logBag,
  stats,
  json,
  writeSSEHeaders,
  routing = {},
  projectRoot,
  ops = {},
  stickyRouter = null,
  sessions = null,
  body = null,
  captureOutbound = false,
  requestStartedAt = Date.now(),
  refreshAdmission = null,
  accountGate = null,
  ownerScope = null,
  testSignal,
  testPriority = 0,
}) {
  const codex = normalizeCodexRouting(routing.codex)
  const allowed = isCodexProtocolAllowed(protocol, { codex })
  if (!allowed.ok) {
    stats.errors++
    logBag.via = 'codex-kernel'
    logBag.error_code = allowed.code
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: allowed.code,
        message: `protocol '${protocol}' is not allowed on the Codex hop`,
      },
    })
  }
  const restriction = restrictCodexClient(req.headers, ctx.body || inbound, { codex }, protocol)
  if (!restriction.ok) {
    stats.errors++
    logBag.via = 'codex-kernel'
    logBag.error_code = restriction.code
    return json(res, 403, {
      error: { type: 'permission_error', code: restriction.code, message: restriction.message },
    })
  }
  // A WebSocket carries multiple requests under one handshake. Restore
  // only the routing fields of a child before stripping client metadata.
  const meta = ctx.body?.client_metadata
  if (protocol === 'openai.responses' && meta?.['x-openai-subagent'] === 'collab_spawn' &&
      typeof meta.thread_id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(meta.thread_id)) {
    const headers = { ...req.headers, 'x-openai-subagent': 'collab_spawn', 'thread-id': meta.thread_id }
    if (!headers['session-id'] && typeof meta.session_id === 'string' && /^[\da-f-]{36}$/i.test(meta.session_id))
      headers['session-id'] = meta.session_id
    req.headers = headers
    logBag.session_id = sessionIdForLog(extractCallerSession({ inbound: ctx.body, headers }))
  }
  const converted = toCodexResponses(protocol, ctx.body, codex.convert, req.headers?.['x-codex-turn-metadata'])
  if (converted.body?.reasoning?.effort === 'ultra') logBag.reasoning_effort = 'ultra'
  if (!converted.ok) {
    stats.errors++
    logBag.via = 'codex-kernel'
    applyOpenaiWashLog(logBag, {
      inboundPath: ctx.path,
      inboundProtocol: protocol,
      converted: false,
    })
    logBag.error_code = converted.code
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: converted.code,
        message: 'request could not be converted to Codex Responses',
      },
    })
  }
  applyOpenaiWashLog(logBag, {
    inboundPath: ctx.path,
    inboundProtocol: protocol,
    converted: converted.converted,
    outboundBody: converted.body,
  })
  const disabledImage = disabledImageTool(converted.body, logBag)
  if (disabledImage) {
    stats.errors++
    logBag.via = 'codex-kernel'
    logBag.error_code = 'model_disabled'
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: 'model_disabled',
        message: `image_generation model '${disabledImage}' is disabled by gateway GPT model policy`,
      },
    })
  }
  const mediaSignal = clientGoneSignal(req, res, testSignal)
  try {
    converted.body = await prepareAstraMedia(converted.body, { signal: mediaSignal.signal })
  } catch (error) {
    if (mediaSignal.signal.reason === ACCOUNT_TEST_PREEMPTED) return finishPreemptedRequest(res, json, logBag, protocol)
    if (mediaSignal.signal.aborted) return
    if (!['invalid_media', 'invalid_request', 'media_unavailable'].includes(error.code)) throw error
    stats.errors++
    logBag.error_code = error.code
    return json(res, error.status, { error: { type: error.status === 503 ? 'server_error' : 'invalid_request_error',
      code: error.code, message: error.message } })
  } finally { mediaSignal.settle() }
  const stream = inbound?.stream !== false && ctx.body?.stream !== false
  const inboundSession = sessionFrom(req, converted.body)
  const sessionMode = outboundSessionMode(routing)
  const callerSession = extractCallerSession({
    inbound: converted.body,
    body: converted.body,
    headers: req.headers,
  })
  // Chat→Responses conversion can surface a session key the raw inbound lacked.
  if (!logBag.session_id) logBag.session_id = sessionIdForLog(callerSession)
  const firstUserIdentity = firstUserIdentityFromCodex(converted.body)
  const hop = ops.streamCodexKernel || streamCodexKernel
  const writeCfg = ops.writeCodexKernelConfig || writeCodexKernelConfig
  const ensure = ops.ensureCodexKernel || ensureCodexKernel
  const anthropicSse = protocol === 'anthropic.messages' ? createAnthropicSseState() : null
  const chatSse =
    protocol === 'openai.chat' || protocol === 'openai.completions'
      ? { id: 'codex', seq: 0, tools: new Map(), sawTool: false }
      : null
  const contextTokens = contextEstimate(converted.body)
  const startedWaiting = Date.now()
  const gone = clientGoneSignal(req, res, testSignal)
  // Only ordinary conversations can wait indefinitely. Pinned diagnostics,
  // scheduled probes and manual tests must always return to their controller.
  const queue = !testPriority && !pinnedVmId(req)
  const responsesStream = stream && protocol === 'openai.responses'
  let betweenRecords = true
  let sentHeartbeat = false
  let nextHeartbeat = startedWaiting + CAPACITY_RECHECK_MS
  const heartbeat = () => {
    if (Date.now() < nextHeartbeat || !betweenRecords || res.writableNeedDrain ||
        res.destroyed || res.writableEnded || gone.signal.aborted) return
    nextHeartbeat = Date.now() + CAPACITY_RECHECK_MS
    try {
      if (req.queuePing) return req.queuePing()
      if (!stream) return res.writeProcessing?.()
      if (!res.headersSent) writeSSEHeaders(res)
      sentHeartbeat = true
      // Codex resets its idle deadline on parsed SSE events. Comments are discarded.
      res.write(responsesStream ? 'event: ping\ndata: {"type":"ping"}\n\n' : ': waiting for account\n\n')
    } catch { gone.cancel() }
  }
  const reply = (response, status, payload) => {
    if (!sentHeartbeat) return json(response, status, payload)
    const error = payload?.error || { code: 'codex_upstream', message: '请求未完成' }
    if (protocol === 'openai.chat' || protocol === 'openai.completions')
      return response.end('data: ' + JSON.stringify({ error }) + '\n\ndata: [DONE]\n\n')
    return response.end('event: error\ndata: ' + JSON.stringify({ type: 'error', error }) + '\n\n')
  }
  const pickOpts = {
    queue, heartbeat, refreshAdmission, continuation: {},
    contextTokens, replayKey: vm => replayClass(dispatchBody(converted.body, vm), contextTokens), refreshQuota: ops.queryOpenaiQuota,
    homeDeadline: startedWaiting + stickyDelay(contextTokens, routing?.pool?.sticky_wait_timeout_ms), waitMs: 0,
    stickyRouter,
    sessions,
    body: { ...(body || inbound), ...converted.body },
    excluded: new Set(),
    routing,
    ownerScope,
  }
  const deadline = startedWaiting + codexWaitTimeoutMs(routing)
  const failoverBudget = codexFailoverBudget(routing)
  const sameRetryDelay = Number(routing?.failover?.same_account_retry_delay_ms)
  const sameRetryDelayMs =
    Number.isFinite(sameRetryDelay) && sameRetryDelay >= 0 ? Math.min(10_000, sameRetryDelay) : 100
  logBag.via = 'codex-kernel'
  logBag.attempt_count = 0
  let last = null
  let hops = 0
  let counted = false
  // Admission, kernel startup and upstream silence can all outlast a queue wake.
  let timer
  const stopHeartbeat = () => clearTimeout(timer)
  const scheduleHeartbeat = () => {
    if (gone.signal.aborted || res.destroyed || res.writableEnded) return
    const wait = nextHeartbeat - Date.now()
    timer = setTimeout(() => {
      heartbeat()
      scheduleHeartbeat()
    }, wait > 0 ? wait : CAPACITY_RECHECK_MS)
    timer.unref?.()
  }
  if (responsesStream && !gone.signal.aborted) {
    gone.signal.addEventListener('abort', stopHeartbeat, { once: true })
    scheduleHeartbeat()
  }
  try {
    for (;;) {
      const admitted = await admitCodexCandidate(projectRoot, req, pickOpts, {
        deadline, signal: gone.signal, onPreempt: gone.onPreempt, testPriority,
      })
      const picked = admitted.picked
      if (!admitted.lease) {
        gone.checkPreemption()
        if (picked.error === 'client_cancelled') {
          logBag.final_state = 'cancelled'
          logBag.error_code = 'client_cancelled'
          if (req.aborted && !res.destroyed && !res.writableEnded) res.end()
          return
        }
        if (picked.error === 'access_changed') {
          logBag.error_code = picked.error
          stats.errors++
          return reply(res, 403, { error: { code: picked.error, message: '等待期间访问权限已变更，请重新发起请求' } })
        }
        // Report the last genuine failure, never a stale 429 from an earlier queue cycle.
        if (last && !pickOpts.rateLimited) break
        return rejectCodexAdmission({ res, json: reply, stats, logBag, picked, model: converted.body?.model })
      }
      const vm = getVm(projectRoot, admitted.vmId)
      const lease = admitted.lease
      pickOpts.rateLimited = false
      if (!vm || !isCodexVm(vm)) {
        lease.release()
        pickOpts.excluded.add(admitted.vmId)
        continue
      }
      if (!counted) {
        counted = true
        stats.requests++
        stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
      }
      const stickyKeys = picked.stickyKeys?.length ? picked.stickyKeys : picked.sessionKey ? [picked.sessionKey] : []
      const stickyBound = picked.bound || picked.responseRoute
      const ownsPin = stickyBound?.vmId === vm.id
      const promoting = picked.home && !picked.rushHome && rushEnabled(vm) && !picked.responseRoute
      const reason = promoting ? 'rush' : picked.moveReason || (pickOpts.moveFrom === stickyBound?.vmId ? pickOpts.moveReason : null)
      const migrate = !!(reason && stickyBound && !ownsPin && !picked.responseRoute)
      const claimsWindow = !!picked.sessionKey && (!stickyBound || ownsPin || migrate)
      let windowGen = null
      let windowTouched = false
      const before = vm.codex?.extra?.codex_5h_used_percent
      const bindSticky = (sessionId) => {
        if (!claimsWindow || !stickyRouter?.bind) return
        for (const key of stickyKeys) {
          const saved = stickyRouter.bind(key, { accountId: vm.id, vmId: vm.id, sessionId },
            migrate ? { migrateFrom: stickyBound } : {})
          if (saved && migrate) {
            try { sessions?.drop?.(stickyBound.vmId, key) }
            catch (error) { console.warn('[codex-cache] stale session cleanup failed', { code: error.code || error.name }) }
          }
        }
      }
      let attemptKind = 'failed'
      try {
        gone.checkPreemption()
        // A true result means the account gate has written the response.
        if (accountGate) {
          logBag.vm_id = vm.id
          const blocked = await accountGate(scopeAccountFromVm(vm))
          gone.checkPreemption()
          if (blocked) return
        }
        if (claimsWindow) {
          try {
            windowGen = sessions?.touch?.(vm.id, picked.sessionKey) ?? null
            windowTouched = true
          } catch {}
        }
        logBag.via = 'codex-kernel'
        const localExit = isLocalEgressProxy(vm.proxy)
        const written = writeCfg(projectRoot, vm, {
              // Same rule as slot start: a node on local egress must leave through
              // that node's forwarder, not the control plane's deployment proxy.
              proxyUrl: localExit && !vmNodeId(vm) ? '' : hostProxyUrlForVm(vm),
              proxyRequired: true,
              routing,
            })
        const ready = await ensure(execFor(projectRoot, vm))
        gone.checkPreemption()
        if (gone.signal.aborted) {
          logBag.final_state = 'cancelled'
          logBag.error_code = 'client_cancelled'
          return
        }
        if (!ready?.ok) {
          // Kernel init failed: this seat goes back and the next candidate is re-admitted.
          last = {
            ok: false,
            status: 503,
            committed: false,
            body: {
              error: {
                type: 'api_error',
                code: 'codex_kernel_unavailable',
                message: `Codex kernel 未就绪（${ready?.reason || 'not_ready'}）。GPT 槽走独立 kernel，不是 wrap cli-hop。`,
              },
            },
          }
          pickOpts.excluded.add(vm.id)
          if (ownsPin) pickOpts.moveReason = 'kernel_unavailable'
          if (!res.headersSent || sentHeartbeat) {
            pickOpts.queue = false
            continue
          }
          stats.errors++
          logBag.error_code = 'codex_kernel_unavailable'
          return json(res, 503, last.body)
        }
        hops += 1
        logBag.vm_id = vm.id
        logBag.attempt_count = hops
        const chunks = []
        const nameSseEvent = createResponsesSseEventNamer()
        let responseServiceTier = null
        let streamedUsage = null
        let streamedImageUsage = null
        let conversionError = null
        let observedResponseId = null, nativeCache = null, observedOutput = null
        const effectiveBody = picked.pin ? converted.body : dispatchBody(converted.body, vm, picked.toolRoute)
        const borrowed = stickyBound && !ownsPin && !migrate
        const backupSession = (borrowed || migrate) && borrowedThread(projectRoot, req, picked.sessionKey, stickyBound, vm.id, effectiveBody.model)
        const attemptStartedAt = Date.now()
        const sessionOptions = {
          boundSessionId: backupSession || stickyBound?.sessionId || '',
          boundVmId: backupSession ? vm.id : stickyBound?.vmId || '',
          vmId: vm.id,
          accountId: vm.id,
          firstUserIdentity,
          clientIp: clientIp(req),
          userAgent: req.headers?.['user-agent'] || '',
          epoch: `${attemptStartedAt}:${vm.id}:${hops}`,
        }
        // passthrough forwards an explicit inbound session verbatim; without
        // one it still derives the deterministic seed instead of sending null.
        const outboundSessionId =
          sessionMode === 'passthrough'
            ? (req.headers?.['x-openai-subagent'] === 'collab_spawn' ? callerSession : inboundSession.session_id) ||
              resolveOutboundSessionId(callerSession, { ...sessionOptions, mode: 'passthrough', officialClient: true })
            : resolveOutboundSessionId(callerSession, { ...sessionOptions, mode: sessionMode })
        const session = {
          session_id: outboundSessionId,
          previous_response_id: picked.rebuildToolHistory ? null : inboundSession.previous_response_id,
          caller_scope: req.apiKeyKind === 'managed' ? `key:${req.apiKeyRecord?.id}` : 'master',
          input_format: protocol,
          resident_scheduled: req.apiKeyKind === 'master' && req.headers?.['x-kin-scheduled-message'] === '1',
        }
        logBag.outbound_session_id = sessionIdForLog(outboundSessionId)
        const outboundBody = applyCodexRebuildBody({ ...effectiveBody, stream: true }, outboundSessionId, sessionMode)
        if (picked.rebuildToolHistory) delete outboundBody.previous_response_id
        const outboundHeaders = codexKernelHeaders(req.headers, outboundBody, session)
        if (captureOutbound) logBag.outbound_body = outboundBody
        logBag.outbound_headers = redactHeaders(outboundHeaders)
        let hopEmitted = false
        const observeFailure = (failure) => {
          const message = failure?.body?.error?.message || failure?.body?.response?.error?.message
          if (failure?.ok !== true && typeof message === 'string') logBag.error_message = message.slice(0, 4000)
          try {
            if (picked.pin && req.apiKeyKind === 'master' && req.headers['x-kin-test-keep'] === '1' &&
                accountFailureKind(failure) !== 'login_required') return null
            return observeAccountFailure(projectRoot, vm.id, failure, {
              routing,
              model: effectiveBody.model,
              test: !!picked.pin,
            })
          } catch (error) {
            console.warn('[account-test] failed to persist guard', { vm_id: vm.id, code: error?.code || error?.name })
          }
        }
        const runHop = () =>
          runCodexKernelHop({
            hop,
            args: {
              exec: execFor(projectRoot, vm),
              signal: gone.signal,
              body: outboundBody,
              reqHeaders: req.headers,
              onCacheDiagnostics: data => { nativeCache = data },
              envelope: {
                body: outboundBody,
                headers: outboundHeaders,
                stream: true,
                session,
                options: { ...codexKernelRequestOptions(routing), cache_diagnostics: true, installation_id: written?.installationId,
                  ...(routing?.system_prompt?.enabled === true && typeof routing.system_prompt.text === 'string'
                    ? { system_prompt: routing.system_prompt.text.slice(0, 64000) } : {}) },
              },
            },
            onReasoningFallback: ({ body: retryBody }) => {
              if (captureOutbound) logBag.outbound_body = retryBody
            },
            onEvent: async (line) => {
              if (typeof line === 'string' && line.startsWith('data:')) {
                try {
                  const event = JSON.parse(line.slice(5).trim())
                  if (event.type === 'response.completed' && typeof event.response?.id === 'string') {
                    observedResponseId = event.response.id
                    observedOutput = event.response.output
                  }
                  if (event.type === 'error' || event.type === 'response.failed') {
                    observeFailure({
                      status: Number(event.error?.status) || 503,
                      body: { error: event.error || event.response?.error },
                    })
                  }
                } catch {
                  /* Non-JSON SSE records carry no account failure. */
                }
              }
              hopEmitted = true
              if (conversionError) return
              const tier = serviceTierFromSseLine(line)
              if (tier) responseServiceTier = tier
              const seen = usageFromSseLine(line)
              if (seen) streamedUsage = preferUsage(streamedUsage, seen)
              const imageGen = imageGenUsageFromSseLine(line)
              if (imageGen) streamedImageUsage = imageGen
              if (!stream) {
                chunks.push(line)
                return
              }
              if (!res.headersSent) writeSSEHeaders(res)
              if (protocol !== 'openai.responses') {
                try {
                  const mapped =
                    protocol === 'anthropic.messages'
                      ? responsesSseToAnthropicEvents(line, anthropicSse)
                      : responsesSseToChatChunk(line, 'codex', chatSse)
                  if (mapped) res.write(mapped)
                } catch (error) {
                  if (error.code !== 'tool_arguments_mismatch') throw error
                  conversionError = { type: 'upstream_protocol_error', code: error.code, message: error.message }
                  res.write(
                    protocol === 'anthropic.messages'
                      ? `event: error\ndata: ${JSON.stringify({ type: 'error', error: conversionError })}\n\n`
                      : `data: ${JSON.stringify({ error: conversionError })}\n\ndata: [DONE]\n\n`,
                  )
                }
                return
              }
              const named = nameSseEvent(line)
              if (named) {
                betweenRecords = named === '\n' || named.endsWith('\n\n')
                nextHeartbeat = Date.now() + CAPACITY_RECHECK_MS
                res.write(named)
              }
            },
          })
        let result = await runHop()
        gone.checkPreemption()
        observeFailure(result)
        // A transient seat-local failure gets the same account up to N retries
        // before the request spends a switch. 401/403/429 are never retried here:
        // they are credential/account state and must move to another seat.
        let sameAccountRetries = result?.transport_retried || result?.reasoning_history_retried ? 1 : 0
        while (
          sameAccountRetries < failoverBudget.maxSameAccountRetries &&
          isRetryableSameCodexAccount(result, {
            headersSent: (res.headersSent && !sentHeartbeat) || hopEmitted,
            conversionError,
            signal: gone.signal,
            accountTestingEnabled: codex.account_testing.enabled,
          })
        ) {
          sameAccountRetries += 1
          hops += 1
          logBag.attempt_count = hops
          logBag.codex_same_account_retried = sameAccountRetries
          await delay(sameRetryDelayMs, undefined, { signal: gone.signal }).catch((error) => {
            if (!gone.signal.aborted) throw error
          })
          gone.checkPreemption()
          if (gone.signal.aborted) {
            logBag.final_state = 'cancelled'
            return
          }
          hopEmitted = false
          result = await runHop()
          gone.checkPreemption()
          observeFailure(result)
        }
        // The log and total duration share ingress time; pool scoring keeps hop TTFT.
        logBag.first_token_ms = Number.isFinite(result?.firstTokenAt)
          ? Math.max(0, result.firstTokenAt - requestStartedAt)
          : (result?.ttftMs ?? null)
        if (conversionError) {
          result.ok = false
          result.status = 502
          result.terminalState = 'incomplete'
          result.body = { error: conversionError }
        }
        ingestCodexHop(projectRoot, vm.id, result, Date.now(), normalizeCodexRouting(pickOpts.routing.codex).quota)
        if (result?.transport_retried) logBag.transport_retried = true
        if (result?.reasoning_history_retried) {
          logBag.attempt_count += 1
          logBag.reasoning_history_retried = true
        }
        last = result
        const hopUsage = result.usage || result.body?.usage || result.body?.response?.usage || null
        const usage = preferUsage(hopUsage, streamedUsage)
        // Responses SSE is not a Claude assistant message, so the stream client
        // reports ok:false / incomplete. A 200 hop that carried tokens still billed.
        const delivered =
          !conversionError && (result?.ok || (Number(result?.status) === 200 && usageTokens(usage) > 0))
        if (delivered) {
          if (result?.ok) logBag.error_message = null
          attemptKind = 'succeeded'
          bindSticky(outboundSessionId)
          if (borrowed) borrowedThread(projectRoot, req, picked.sessionKey, stickyBound, vm.id, effectiveBody.model, outboundSessionId)
          const turnRoute = { vmId: vm.id, sessionId: outboundSessionId, model: effectiveBody.model, tier: effectiveBody.service_tier }
          const recordedTurn = rememberToolTurn(projectRoot, req, picked.sessionKey,
            observedOutput || result.body?.output || result.body?.response?.output, turnRoute)
          if (!picked.pin) {
            const route = ownsPin ? 'reuse' : migrate ? 'move' : stickyBound ? 'borrow' : 'new'
            const current = usesOfficialNativeCodex(vm) ? syncLatestNativeQuota(projectRoot, vm,
              normalizeCodexRouting(pickOpts.routing.codex || pickOpts.routing).quota) : vm
            const after = current.client_account?.quota_observed_at > vm.client_account?.quota_observed_at
              ? current.codex?.extra?.codex_5h_used_percent : undefined
            if (migrate && contextTokens >= 32000 && openAIRuntimeSignals(vm.id).inFlight === 1 &&
                vm.codex?.extra?.codex_5h_reset_at === current.codex?.extra?.codex_5h_reset_at)
              observeReplay(replayClass(effectiveBody, contextTokens), before, after)
            logBag.cache_route = { route, reason: migrate ? reason : route === 'borrow' ? pickOpts.borrowReason || 'busy' : route,
              warm_backup: !!backupSession, rebuilt_tool_history: !!picked.rebuildToolHistory,
              wait_ms: pickOpts.waitMs, context_tokens: contextTokens, before_5h: before, after_5h: after,
              thread: nativeCache?.thread, replay_tokens: nativeCache?.replay_tokens, compact_tokens: nativeCache?.compact_tokens }
          }
          rememberCodexResponse(projectRoot, req, observedResponseId || result.body?.id || result.body?.response?.id, {
            ...recordedTurn, retentionMs: nativeCache?.retention_ms,
          })
          const extracted = extractOpenaiUsage(usage)
          const serviceTier = responseServiceTier || usage?.service_tier || effectiveBody.service_tier || null
          const disjoint = extracted ? openaiAnthropicUsageFromExtract(extracted) : null
          const logged = disjointOpenaiUsage(usage && serviceTier ? { ...usage, service_tier: serviceTier } : usage)
          logBag.usage = logged
          const imageUsage =
            result.body?.tool_usage?.image_gen || result.body?.response?.tool_usage?.image_gen || streamedImageUsage
          if (imageUsage) logBag.image_usage = imageUsage
          logBag.input_tokens = disjoint?.input_tokens ?? usage?.input_tokens ?? usage?.prompt_tokens ?? null
          logBag.output_tokens = disjoint?.output_tokens ?? usage?.output_tokens ?? usage?.completion_tokens ?? null
          logBag.cache_read_tokens =
            disjoint?.cache_read_input_tokens ??
            extracted?.cached_tokens ??
            usage?.input_tokens_details?.cached_tokens ??
            usage?.cache_read_tokens ??
            null
          logBag.cache_creation_tokens =
            disjoint?.cache_creation_input_tokens ??
            extracted?.cache_write_tokens ??
            usage?.input_tokens_details?.cache_write_tokens ??
            usage?.cache_creation_tokens ??
            null
          if (!isManualPelican(req, vm.id)) reportOpenAIAttempt(vm.id, 'succeeded', result.ttftMs ?? null)
          logBag.final_state = result?.ok ? result.terminalState || 'verified' : 'verified'
          logBag.upstream_model = effectiveBody.model
          logBag.service_tier = serviceTier
          if (hops > 1) logBag.codex_failed_over = true
          if (!stream) {
            let body
            try {
              const assembled = assembleCodexBodyFromSse(chunks, result.body || {})
              body =
                protocol === 'anthropic.messages'
                  ? codexBodyToAnthropicMessage(assembled, effectiveBody.model)
                  : assembled
            } catch (error) {
              if (!isToolArgumentsError(error)) throw error
              stats.errors++
              logBag.error_code = error.code
              logBag.final_state = 'incomplete'
              return json(res, 502, {
                error: { type: 'upstream_protocol_error', code: error.code, message: error.message },
              })
            }
            return json(res, 200, body)
          }
          if (!res.headersSent) writeSSEHeaders(res)
          return res.end()
        }
        const failure = result?.body?.error
        if (failure?.code !== 'context_length_exceeded')
          reportOpenAIAttempt(vm.id, attemptKind, result?.ttftMs ?? null)
        if (failure?.code === 'codex_rpc_timeout')
          console.warn('[codex-rpc] timed out', { vm_id: vm.id, method: failure.rpc_method || null })
        const failureHold = codexFailureHold(result)
        if (failureHold) holdOpenAIAccount(vm.id, failureHold)
        if ((res.headersSent && !sentHeartbeat) || hopEmitted) {
          stats.errors++
          logBag.error_code = result?.body?.error?.code || 'codex_upstream'
          logBag.upstream_status = result?.status || 0
          return res.end()
        }
        if (isCodexFailoverError(result)) {
          pickOpts.rateLimited = Number(result.status) === 429 ||
            ['usage_limit_reached', 'usage_limit_exceeded', 'rate_limit_exceeded'].includes(failure?.code)
          pickOpts.queue = queue && pickOpts.rateLimited
          pickOpts.excluded.add(vm.id)
          if (ownsPin) pickOpts.moveReason = 'upstream_failure'
          continue
        }
        break
      } finally {
        lease.release()
        if (windowTouched) {
          try {
            sessions?.release?.(vm.id, picked.sessionKey, { gen: windowGen })
          } catch {}
        }
      }
    }
  } catch (error) {
    if (gone.signal.reason === ACCOUNT_TEST_PREEMPTED) return finishPreemptedRequest(res, json, logBag, protocol)
    throw error
  } finally {
    stopHeartbeat()
    gone.signal.removeEventListener('abort', stopHeartbeat)
    gone.settle()
  }
  stats.errors++
  logBag.error_code = last?.body?.error?.code || 'codex_upstream'
  logBag.upstream_status = last?.status || 0
  return reply(res, last?.status || 502, last?.body || { error: { type: 'api_error', code: 'codex_upstream' } })
}

/** No seat was admitted and nothing ran: say which gate stopped the request. */
function rejectCodexAdmission({ res, json, stats, logBag, picked, model }) {
  stats.errors++
  logBag.error_code = picked.error || 'no_codex_vm'
  if (picked.error === 'platform_mismatch') {
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: 'platform_mismatch',
        message: `vm '${picked.pin}' is not a GPT slot`,
      },
    })
  }
  if (picked.error === 'key_group_mismatch') {
    return json(res, 403, {
      error: {
        type: 'permission_error',
        code: 'key_group_mismatch',
        message: '此密钥不能调用 openai',
      },
    })
  }
  if (picked.error === 'vm_pool_unavailable') {
    return json(res, 403, {
      error: {
        type: 'permission_error',
        code: 'vm_pool_unavailable',
        message: picked.message || '账号池不可用',
      },
    })
  }
  if (picked.error === 'model_not_allowed') {
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: 'model_not_allowed',
        message: `model '${model || ''}' is not allowed on any GPT slot`,
        param: 'model',
      },
    })
  }
  if (picked.error === 'response_not_portable') {
    return json(res, 409, {
      error: {
        type: 'invalid_request_error',
        code: 'response_not_portable',
        message: '原账号无法续接。请移除 previous_response_id，携带完整用户消息、工具调用及对应结果重新发起',
      },
    })
  }
  if (
    picked.error === 'capacity_unavailable' ||
    picked.error === 'pool_wait_queue_full'
  ) {
    // Queue-full has no retryAt. Every Codex pool_overloaded 429 still advertises >= 1s.
    const waitMs = Number(picked.retryAt) - Date.now()
    const retryAfterSec = Math.max(1, waitMs > 0 ? Math.ceil(waitMs / 1000) : 0)
    if (!res.headersSent) res.setHeader?.('retry-after', String(retryAfterSec))
    return json(res, 429, {
      error: {
        type: 'rate_limit_error',
        code: 'pool_overloaded',
        message: CLIENT_POOL_BUSY_MESSAGE,
        details: { reason: picked.error },
      },
    })
  }
  if (picked.error === 'account_cooldown') {
    return json(res, 409, { error: { code: picked.error, message: '账号维护或冷却中，暂停新请求' } })
  }
  if (picked.error === 'reauthorization_cooldown') {
    if (!res.headersSent) res.setHeader?.('retry-after', String(Math.max(1, Math.ceil((picked.retryAt - Date.now()) / 1000))))
    return json(res, 409, {
      error: { type: 'api_error', code: picked.error, message: '账号重新登录后正在保护冷却，请在到期后测试' },
    })
  }
  if (picked.error === 'pool_resting') {
    // Every slot is off-shift: 503 like the Claude pool, timed to the first window open.
    const waitMs = Number(picked.retryAt) - Date.now()
    if (!res.headersSent) res.setHeader?.('retry-after', String(Math.max(1, Math.ceil(waitMs / 1000) || 1)))
    return json(res, 503, {
      error: {
        type: 'api_error',
        code: ErrorCode.POOL_UNAVAILABLE,
        message: CLIENT_POOL_UNAVAILABLE_MESSAGE,
        details: { reason: 'pool_resting' },
      },
    })
  }
  if (picked.error === 'quota_exhausted') {
    return json(res, 503, {
      error: { type: 'api_error', code: 'quota_exhausted', message: 'OpenAI 号池额度已耗尽' },
    })
  }
  return json(res, 503, {
    error: { type: 'api_error', code: picked.error || 'no_codex_vm', message: 'no Codex kernel VM is configured' },
  })
}

// Codex web search (`web.run`) is a plain JSON POST to `{base_url}/alpha/search`. Responses-Lite
// models (gpt-6.1-sol, gpt-6-astra) have no hosted web_search tool, and the CLI fails the whole
// turn on a non-2xx answer, so a missing route breaks every turn that searches.
const CODEX_SEARCH_TIMEOUT_MS = 120000
// The backend answers "Unknown parameter" for these.
const CODEX_SEARCH_DROP_FIELDS = Object.freeze(['prompt_cache_key', 'prompt_cache_retention', 'store'])
/**
 * One JSON POST to a Codex backend endpoint (search, images) on one slot.
 * Resolves `{ status, text, headers }`, or `{ status: 0, error }`.
 */
async function postCodexJson({
  url,
  timeoutMs,
  projectRoot,
  vm,
  body,
  turnMetadata,
  extraHeaders = {},
  fetchImpl,
  nativeCall = callNativeAccount,
  signal,
}) {
  const kind =
    url === CODEX_SEARCH_URL
      ? 'search'
      : url === CODEX_IMAGE_GENERATIONS_URL
        ? 'image_generate'
        : url === CODEX_IMAGE_EDITS_URL
          ? 'image_edit'
          : null
  if (!kind)
    return {
      status: 400,
      text: JSON.stringify({ error: { code: 'invalid_native_endpoint', message: 'Unsupported native endpoint' } }),
      headers: {},
    }
  try {
    const result = await nativeCall({
      projectRoot,
      vmId: vm.id,
      operation: 'auxiliary',
      signal,
      kind,
      body,
      turn_metadata: turnMetadata || null,
      image_turn_id: extraHeaders['x-codex-image-turn-id'] || null,
    })
    if (!result?.body || typeof result.body !== 'object')
      throw Object.assign(new Error('Codex client returned an invalid JSON result'), {
        code: 'upstream_invalid_body',
        status: 502,
      })
    return { status: 200, text: JSON.stringify(result.body), headers: result.headers || {} }
  } catch (error) {
    return {
      status: error.status || 502,
      text: JSON.stringify({ error: { code: error.code || 'native_auxiliary_failed', message: error.message } }),
      headers: {},
    }
  }
}

function postCodexSearch(args) {
  return postCodexJson({ ...args, url: CODEX_SEARCH_URL, timeoutMs: CODEX_SEARCH_TIMEOUT_MS })
}

function isSearchFailover(out) {
  const status = Number(out?.status) || 0
  return status === 0 || status === 401 || status === 402 || status === 403 || status === 429 || status >= 500
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * POST /v1/alpha/search for Codex web search. Not inference: no session window, sticky bind
 * or latency report, but the call holds a seat on the slot it runs on. Auth/quota/rate-limit
 * failures move to the next GPT slot; anything else is the backend's answer, passed through.
 */
export async function handleCodexSearch({
  req,
  res,
  body,
  logBag,
  stats,
  json,
  routing = {},
  projectRoot,
  stickyRouter = null,
  ops = {},
  ownerScope = null,
}) {
  logBag.via = 'codex-search'
  const reject = (status, type, code, message) => {
    stats.errors++
    logBag.error_code = code
    return json(res, status, { error: { type, code, message } })
  }
  const codex = normalizeCodexRouting(routing.codex)
  if (!codex.enabled) return reject(400, 'invalid_request_error', 'codex_disabled', 'Codex routing is disabled')
  const restriction = restrictCodexClient(req.headers, body, { codex }, 'openai.search')
  if (!restriction.ok) return reject(403, 'permission_error', restriction.code, restriction.message)
  if (!body || typeof body !== 'object' || typeof body.model !== 'string' || !body.model.trim()) {
    return reject(400, 'invalid_request_error', 'model_required', 'model is required')
  }
  const outbound = { ...body }
  for (const key of CODEX_SEARCH_DROP_FIELDS) delete outbound[key]
  const turnMetadata = headerString(req.headers, 'x-codex-turn-metadata')
  const post = ops.postCodexSearch || postCodexSearch
  const pickOpts = { stickyRouter, sessions: null, body: outbound, excluded: new Set(), ownerScope }
  const deadline = Date.now() + codexWaitTimeoutMs(routing)
  const gone = clientGoneSignal(req, res)
  let last = null
  let attempts = 0
  try {
    for (;;) {
      const admitted = await admitCodexCandidate(projectRoot, req, pickOpts, {
        deadline, signal: gone.signal, onPreempt: gone.onPreempt,
      })
      if (!admitted.lease) {
        gone.checkPreemption()
        if (admitted.picked.error === 'client_cancelled') {
          logBag.final_state = 'cancelled'
          return
        }
        if (last) break
        return rejectCodexAdmission({ res, json, stats, logBag, picked: admitted.picked, model: outbound.model })
      }
      try {
        gone.checkPreemption()
        const vm = getVm(projectRoot, admitted.vmId)
        pickOpts.excluded.add(admitted.vmId)
        if (!vm || !isCodexVm(vm)) continue
        if (!attempts) {
          stats.requests++
          stats.by_route['openai.search'] = (stats.by_route['openai.search'] || 0) + 1
        }
        attempts += 1
        logBag.vm_id = vm.id
        logBag.account_id = vm.id
        logBag.attempt_count = attempts
        last = await post({
          projectRoot,
          vm,
          body: outbound,
          turnMetadata,
          nativeCall: ops.nativeCall,
          signal: gone.signal,
        })
        gone.checkPreemption()
        logBag.upstream_status = last.status || null
        ingestCodexHop(projectRoot, vm.id, {
          ok: last.status >= 200 && last.status < 300,
          status: last.status,
          headers: last.headers || {},
          body: parseJson(last.text),
        })
        if (!isSearchFailover(last)) break
      } finally {
        admitted.lease.release()
      }
    }
  } catch (error) {
    if (gone.signal.reason === ACCOUNT_TEST_PREEMPTED) return finishPreemptedRequest(res, json, logBag)
    throw error
  } finally {
    gone.settle()
  }
  if (!last.status) {
    logBag.final_state = 'upstream_error'
    return reject(502, 'api_error', last.error || 'upstream_transport', 'Codex search upstream request failed')
  }
  const payload = parseJson(last.text)
  if (payload === undefined) {
    logBag.final_state = 'upstream_error'
    return reject(
      502,
      'api_error',
      'upstream_invalid_body',
      `Codex search upstream answered ${last.status} without JSON`,
    )
  }
  logBag.final_state = last.status < 300 ? 'verified' : 'upstream_error'
  if (last.status >= 400) {
    stats.errors++
    logBag.error_code = payload?.error?.code || `upstream_${last.status}`
  }
  return json(res, last.status, payload)
}

// Image generation runs for minutes. codex-proxy-rs sets no total deadline on these JSON endpoints
// (connect timeout only); the proxy fetch here needs one, so it is generous.
const CODEX_IMAGES_TIMEOUT_MS = 600000
const CODEX_IMAGES_URLS = Object.freeze({
  generations: CODEX_IMAGE_GENERATIONS_URL,
  edits: CODEX_IMAGE_EDITS_URL,
})

/** Official Codex `image_generation_available` excludes Free (codex-proxy-rs credential/selector.rs). */
function isFreePlanSlot(projectRoot, vm) {
  const plan = vm?.codex?.plan_type || readCodexAccounts(projectRoot, vm.id)[0]?.chatgpt_plan_type || ''
  return String(plan).trim().toLowerCase() === 'free'
}

/**
 * POST /v1/images/{generations,edits}: native Codex Images JSON, passed through on one slot
 * (codex-proxy-rs `gateway-api/src/openai/images`). No inference session window; an
 * `x-codex-image-turn-id` keeps one edit turn on the slot that served it.
 */
export async function handleCodexImages({
  req,
  res,
  kind,
  body,
  logBag,
  stats,
  json,
  routing = {},
  projectRoot,
  stickyRouter = null,
  ops = {},
  ownerScope = null,
}) {
  logBag.via = 'codex-images'
  const reject = (status, type, code, message) => {
    stats.errors++
    logBag.error_code = code
    return json(res, status, { error: { type, code, message } })
  }
  const codex = normalizeCodexRouting(routing.codex)
  if (!codex.enabled) return reject(400, 'invalid_request_error', 'codex_disabled', 'Codex routing is disabled')
  const restriction = restrictCodexClient(req.headers, body, { codex }, 'openai.images')
  if (!restriction.ok) return reject(403, 'permission_error', restriction.code, restriction.message)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return reject(400, 'invalid_request_error', 'invalid_request', 'Images request body must be a JSON object')
  }
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (model) {
    logBag.image_model = canonicalImageToolModel(model) || model
    if (isImageToolModelEnabled(model) === false) {
      return reject(
        400,
        'invalid_request_error',
        'model_disabled',
        `image model '${model}' is disabled by gateway GPT model policy`,
      )
    }
  }
  const excluded = new Set()
  let usable = 0
  for (const item of listVms(projectRoot)) {
    if (!isCodexVm(item)) continue
    if (isFreePlanSlot(projectRoot, getVm(projectRoot, item.id) || item)) excluded.add(item.id)
    else usable += 1
  }
  if (!usable && excluded.size) {
    return reject(
      403,
      'permission_error',
      'image_generation_unavailable',
      'Image generation is not available on Free-plan GPT slots',
    )
  }
  const turnMetadata = headerString(req.headers, 'x-codex-turn-metadata')
  const imageTurnId = headerString(req.headers, 'x-codex-image-turn-id')
  const extraHeaders = imageTurnId ? { 'x-codex-image-turn-id': imageTurnId } : {}
  const post = ops.postCodexJson || postCodexJson
  // Selection-only body: the turn id becomes the sticky session; the upstream body is untouched.
  const pickBody = { model: model || null, ...(imageTurnId ? { session_id: `codex-image-turn:${imageTurnId}` } : {}) }
  const pickOpts = { stickyRouter, sessions: null, body: pickBody, excluded, ownerScope }
  const deadline = Date.now() + codexWaitTimeoutMs(routing)
  const gone = clientGoneSignal(req, res)
  let last = null
  let attempts = 0
  try {
    for (;;) {
      const admitted = await admitCodexCandidate(projectRoot, req, pickOpts, {
        deadline, signal: gone.signal, onPreempt: gone.onPreempt,
      })
      if (!admitted.lease) {
        gone.checkPreemption()
        if (admitted.picked.error === 'client_cancelled') {
          logBag.final_state = 'cancelled'
          return
        }
        if (last) break
        return rejectCodexAdmission({ res, json, stats, logBag, picked: admitted.picked, model })
      }
      try {
        gone.checkPreemption()
        const vm = getVm(projectRoot, admitted.vmId)
        excluded.add(admitted.vmId)
        if (!vm || !isCodexVm(vm)) continue
        if (!attempts) {
          stats.requests++
          stats.by_route['openai.images'] = (stats.by_route['openai.images'] || 0) + 1
        }
        attempts += 1
        logBag.vm_id = vm.id
        logBag.account_id = vm.id
        logBag.attempt_count = attempts
        last = await post({
          url: CODEX_IMAGES_URLS[kind] || CODEX_IMAGE_GENERATIONS_URL,
          timeoutMs: CODEX_IMAGES_TIMEOUT_MS,
          projectRoot,
          vm,
          body,
          turnMetadata,
          extraHeaders,
          nativeCall: ops.nativeCall,
          signal: gone.signal,
        })
        gone.checkPreemption()
        logBag.upstream_status = last.status || null
        ingestCodexHop(projectRoot, vm.id, {
          ok: last.status >= 200 && last.status < 300,
          status: last.status,
          headers: last.headers || {},
          body: parseJson(last.text),
        })
        if (last.status >= 200 && last.status < 300 && stickyRouter?.bind) {
          const move = admitted.picked.moveReason && admitted.picked.bound
          for (const key of admitted.picked.stickyKeys || [])
            stickyRouter.bind(key, { accountId: vm.id, vmId: vm.id }, move ? { migrateFrom: move } : {})
        }
        if (!isSearchFailover(last)) break
      } finally {
        admitted.lease.release()
      }
    }
  } catch (error) {
    if (gone.signal.reason === ACCOUNT_TEST_PREEMPTED) return finishPreemptedRequest(res, json, logBag)
    throw error
  } finally {
    gone.settle()
  }
  if (!last.status) {
    logBag.final_state = 'upstream_error'
    return reject(502, 'api_error', last.error || 'upstream_transport', 'Codex images upstream request failed')
  }
  const payload = parseJson(last.text)
  if (payload === undefined) {
    logBag.final_state = 'upstream_error'
    return reject(
      502,
      'api_error',
      'upstream_invalid_body',
      `Codex images upstream answered ${last.status} without JSON`,
    )
  }
  logBag.final_state = last.status < 300 ? 'verified' : 'upstream_error'
  if (last.status >= 400) {
    stats.errors++
    logBag.error_code = payload?.error?.code || `upstream_${last.status}`
  } else if (payload?.usage && typeof payload.usage === 'object') {
    logBag.image_usage = payload.usage
  }
  return json(res, last.status, payload)
}
