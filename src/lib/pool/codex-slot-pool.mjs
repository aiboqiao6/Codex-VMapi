import { rushEnabled, dispatchHold, dispatchQuota } from './codex-dispatch.mjs'
import { runway } from './codex-cache-policy.mjs'
import { residentCooldownActive } from './resident-account-policy.mjs'
/**
 * GPT slot pool. The Claude pool scheduler never sees these VMs (`evaluateSlotGate`
 * returns `codex_vm`). A Codex hop picks here, then failovers on
 * quota/auth before any SSE byte is committed.
 */
import { isCodexVm } from '../vm/vm-kind.mjs'
import {
  extraToCodexSnapshot,
  normalizeCodexLimits,
  codexQuotaPark,
  hasSpendableCodexCredits,
} from '../protocol/codex-usage.mjs'
import { isLeftoverQuotaScheduleOff, isQuotaWindowReason } from './availability.mjs'
import { orderOpenAIAccounts } from './openai-account-selector.mjs'
import { expiresAtToMs } from '../oauth/oauth-credentials.mjs'
import {
  bumpOpenAICursor,
  openAIAccountHold,
  openAIProxyInFlight,
  openAIRuntimeSignals,
  readOpenAICursor,
} from './openai-account-runtime.mjs'
import { modelMatchesAllowlist } from './slot-model-gate.mjs'
import { proxyBlockedReason } from '../vm/proxy-policy.mjs'
import { activeHoursOf, evaluateActiveHours } from './active-hours.mjs'
import {
  effectiveOpenAIPolicy, evaluateOpenAIQuotaGate, normalizeOpenAIQuotaPolicy,
} from './openai-quota-policy.mjs'
import { parseResetMs } from './quota-window.mjs'
import { accountHealthOf, admissionHealthBlocked, accountFailureKind } from './account-health-policy.mjs'

// `stopped` is leftover Claude docker lifecycle. Codex kernel is independent.
const HARD_UNAVAILABLE = new Set(['dead', 'error', 'disabled'])

export function isCodexSlotReady(vm, now = Date.now(), { scheduledMessage = false } = {}) {
  if (!vm || !isCodexVm(vm)) return false
  if (vm.native_handoff_required === true) return false
  const degradedSession = scheduledMessage && accountHealthOf(vm)?.status === 'degraded'
  if ((!degradedSession && admissionHealthBlocked(vm, now)) || residentCooldownActive(vm, now)) return false
  if (proxyBlockedReason(vm.proxy)) return false
  if (vm.schedulable === false && !isLeftoverQuotaScheduleOff(vm)) return false
  if (!vm.has_token) return false
  // An expired access token with no refresh token can never succeed: the
  // kernel has nothing to rotate and every hop answers 401.
  const expMs = expiresAtToMs(vm.expires_at || vm.codex?.expires_at)
  if (expMs && expMs <= now && !vm.has_refresh) return false
  const status = String(vm.status || '').toLowerCase()
  if (HARD_UNAVAILABLE.has(status) || (vm.codex_backend === 'official_native' && status !== 'running')) return false
  return true
}

export function isCodexSlotParked(vm, now = Date.now(), policy = null, { manualPelican = false } = {}) {
  return !!vm?.maintenance || (!manualPelican &&
    (residentCooldownActive(vm, now) || isCodexSlotParkedByQuota(vm, now, policy)))
}

function isCodexSlotParkedByQuota(vm, now, policy) {
  const until = Date.parse(vm?.codex_limited_until || '')
  if (Number.isFinite(until) && until > now) return true
  return extraPark(vm, now).limited || evaluateOpenAIQuotaGate(vm, policy || {}, now).limited
}

function extraPark(vm, now) {
  return codexQuotaPark(extraFromSummary(vm), now, { waiveWindowCaps: !rushEnabled(vm) && hasSpendableCodexCredits(vm, now) })
}

function extraFromSummary(vm) {
  const extra = vm?.codex?.extra || vm?.codex_extra
  if (extra && typeof extra === 'object') {
    return vm?.client_account?.has_5h_limit === false ? { ...extra, codex_has_5h_limit: false } : extra
  }
  const usage = vm?.codex_usage
  const windows = Array.isArray(usage?.windows) ? usage.windows : []
  const w5 = windows.find((w) => w?.id === '5h') || {}
  const w7 = windows.find((w) => w?.id === '7d') || {}
  const limits = usage?.limits || {}
  return {
    codex_has_5h_limit: vm?.client_account?.has_5h_limit,
    codex_5h_used_percent: w5.used_percent ?? limits.used_5h_percent,
    codex_7d_used_percent: w7.used_percent ?? limits.used_7d_percent,
    codex_5h_reset_at: w5.reset_at ?? limits.reset_5h_at ?? vm?.reset_5h,
    codex_7d_reset_at: w7.reset_at ?? limits.reset_7d_at ?? vm?.reset_7d,
    codex_5h_window_minutes: w5.window_minutes ?? limits.window_5h_minutes ?? 300,
    codex_7d_window_minutes: w7.window_minutes ?? limits.window_7d_minutes ?? 10080,
    codex_limited_until: vm?.codex_limited_until || null,
  }
}

function stressOf(vm) {
  const u5 = Number(vm?.utilization_5h)
  const u7 = Number(vm?.utilization_7d)
  if (!Number.isFinite(u5) && !Number.isFinite(u7)) {
    const limits = normalizeCodexLimits(extraToCodexSnapshot(extraFromSummary(vm)))
    const p5 = Number(limits.used_5h_percent)
    const p7 = Number(limits.used_7d_percent)
    const a = Number.isFinite(p5) ? p5 / 100 : 0
    const b = Number.isFinite(p7) ? p7 / 100 : 0
    return Math.max(a, b)
  }
  return Math.max(Number.isFinite(u5) ? u5 : 0, Number.isFinite(u7) ? u7 : 0)
}

function parkUntil(vm, now) {
  const until = Date.parse(vm?.codex_limited_until || '')
  if (Number.isFinite(until)) return until
  return extraPark(vm, now).until || now
}

/**
 * Ordered candidate ids. Pinned master hops stay on that slot.
 * Ready slots first (lowest 5h/7d stress), parked slots last so a
 * total-exhaust pool still has somewhere to fail instead of 503.
 */
export function pickCodexSlots(vms, { pin = null, now = Date.now(), quotaPolicy = null, model = null, manualPelican = false } = {}) {
  const list = Array.isArray(vms) ? vms : []
  if (pin) {
    const vm = list.find((item) => item?.id === pin) || null
    if (!vm || !isCodexVm(vm)) return { error: 'platform_mismatch', pin, ids: [], ready: [], parked: [] }
    if (vm.maintenance || (!manualPelican && residentCooldownActive(vm, now)))
      return { error: 'account_cooldown', pin, ids: [], ready: [], parked: [] }
    const blocked = proxyBlockedReason(vm.proxy)
    if (blocked) return { error: blocked, pin, ids: [], ready: [], parked: [] }
    if (!manualPelican && isCodexSlotParkedByQuota(vm, now, quotaPolicy))
      return { error: 'quota_exhausted', pin, ids: [], ready: [], parked: [] }
    return { ids: [vm.id], pin, ready: [vm.id], parked: [] }
  }
  const ready = []
  const parked = []
  const resting = []
  let restUntil = null
  for (const vm of list) {
    if (!isCodexSlotReady(vm, now)) continue
    // Operator rest window: not even a parked fallback — the slot is off-shift.
    const rest = evaluateActiveHours(activeHoursOf(vm), now, vm.timezone)
    if (!rest.active && !rushEnabled(vm)) {
      resting.push(vm.id)
      // Only a slot that could serve this model promises a wake time.
      if (codexSlotAllowsModel(vm, model)) restUntil = restUntil == null ? rest.until : Math.min(restUntil, rest.until)
      continue
    }
    if (isCodexSlotParked(vm, now, quotaPolicy)) parked.push(vm)
    else ready.push(vm)
  }
  ready.sort((a, b) => {
    const d = stressOf(a) - stressOf(b)
    return d !== 0 ? d : String(a.id).localeCompare(String(b.id))
  })
  parked.sort((a, b) => {
    const d = parkUntil(a, now) - parkUntil(b, now)
    return d !== 0 ? d : String(a.id).localeCompare(String(b.id))
  })
  const ids = [...ready, ...parked].map((vm) => vm.id)
  if (!ids.length) {
    // Every ready slot is off-shift: a wait, not a missing pool.
    if (restUntil != null) return { error: 'pool_resting', retryAt: restUntil, ids: [], ready: [], parked: [], resting }
    return { error: 'no_codex_vm', ids: [], ready: [], parked: [], resting }
  }
  return {
    ids,
    ready: ready.map((vm) => vm.id),
    parked: parked.map((vm) => vm.id),
    resting,
  }
}

function quotaRemainingRank(vm) {
  const u5 = Number(vm?.utilization_5h)
  const u7 = Number(vm?.utilization_7d)
  let used = null
  if (Number.isFinite(u5) || Number.isFinite(u7)) {
    used = Math.max(Number.isFinite(u5) ? u5 : 0, Number.isFinite(u7) ? u7 : 0)
  } else {
    const limits = normalizeCodexLimits(extraToCodexSnapshot(extraFromSummary(vm)))
    const p5 = Number(limits.used_5h_percent)
    const p7 = Number(limits.used_7d_percent)
    if (Number.isFinite(p5) || Number.isFinite(p7)) {
      used = Math.max(Number.isFinite(p5) ? p5 / 100 : 0, Number.isFinite(p7) ? p7 / 100 : 0)
    }
  }
  if (used == null) return null
  return Math.round((1 - Math.min(1, Math.max(0, used))) * 10_000)
}

function quotaResetAt(vm) {
  const extra = extraFromSummary(vm)
  const limits = normalizeCodexLimits(extraToCodexSnapshot(extra))
  const resets = [limits.reset_5h_at, limits.reset_7d_at, vm?.reset_5h, vm?.reset_7d]
    .map((value) => Date.parse(value || ''))
    .filter((value) => Number.isFinite(value))
  if (!resets.length) return null
  return Math.min(...resets)
}

export function codexAccountStatus(vm, now = Date.now(), policy = null) {
  if (!vm || !isCodexVm(vm)) return 'error'
  if (admissionHealthBlocked(vm, now)) return 'disabled'
  if (proxyBlockedReason(vm.proxy)) return 'disabled'
  if (vm.schedulable === false && !isLeftoverQuotaScheduleOff(vm)) return 'disabled'
  const status = String(vm.status || '').toLowerCase()
  if (status === 'disabled') return 'disabled'
  if (status === 'dead' || status === 'error') return 'error'
  if (!vm.has_token) return 'error'
  if (residentCooldownActive(vm, now) || dispatchHold(vm, openAIAccountHold(vm.id, now))) return 'cooldown'
  if (isCodexSlotParked(vm, now, policy) || codexQuotaWindowReason(vm, now)) return 'quota_exhausted'
  return 'normal'
}

/** Panel allowlist on a GPT slot. No model or no list means allowed. */
export function codexSlotAllowsModel(vm, model) {
  if (!model) return true
  return modelMatchesAllowlist(model, vm?.allowed_models ?? vm?.policy?.allowed_models)
}

export function codexAccountCandidate(vm, now = Date.now(), signals = null, policy = null, { manualPelican = false } = {}) {
  const runtime = signals || openAIRuntimeSignals(vm?.id, now)
  const effective = effectiveOpenAIPolicy(vm, normalizeOpenAIQuotaPolicy(policy))
  const proxyId = vm.proxy?.id || vm.proxy_id || null
  return {
    id: vm.id,
    proxyId,
    proxyInFlight: openAIProxyInFlight(proxyId),
    weight: Number(vm?.policy?.weight ?? vm?.weight ?? 1) || 1,
    concurrency: !manualPelican && (vm.codex?.extra?.codex_5h_used_percent ?? vm.utilization_5h * 100) >=
      dispatchQuota(vm, normalizeOpenAIQuotaPolicy(policy)).limit_5h * 100 - 5 ? 1 : effective.max_concurrency,
    maxRpm: effective.max_rpm,
    maxSessions: effective.max_sessions,
    rpmCount: runtime.rpmCount || 0,
    rpmResetAt: runtime.rpmResetAt ?? null,
    status: codexAccountStatus(vm, now, policy),
    inFlight: runtime.inFlight || 0,
    lastStartedAt: runtime.lastStartedAt ?? null,
    quotaResetAt: quotaResetAt(vm),
    quotaRemainingRank: quotaRemainingRank(vm),
    failureRateBps: runtime.failureRateBps || 0,
    firstOutputLatencyMs: runtime.firstOutputLatencyMs ?? null,
  }
}

/**
 * OpenAI pool order. Session affinity is a preferred account.
 * Remaining ids are the same decision with that account excluded.
 * Quota-exhausted slots stay out of the hop list.
 *
 * `home` is the live bound slot. New conversations prefer accounts below
 * their configured `max_sessions` target. Every runnable account stays eligible.
 * `boundState` is `gone` only when the bound slot left the pool for good
 * (quota, credential, operator, model); `resting` when it is outside its
 * working window (back tomorrow, but not for this request); a busy home is
 * still `live`.
 */
export function orderCodexSessionSlots(
  vms,
  {
    pin = null,
    manualPelican = false,
    boundVmId = null,
    sessionKey = null,
    sessionLimit = null,
    quotaPolicy = null,
    idleMin = 5,
    now = Date.now(),
    strategy = 'smart',
    contextTokens = 0, replayKey = null, warmThread = null,
    requestIntervalMs = 0,
    roundRobinCursor = null,
    model = null,
    excluded = null,
  } = {},
) {
  const list = Array.isArray(vms) ? vms : []
  const byId = new Map(list.map((vm) => [vm.id, vm]))
  const policy = normalizeOpenAIQuotaPolicy(quotaPolicy)
  const found = pickCodexSlots(vms, { pin, now, quotaPolicy: policy, model, manualPelican })
  const boundResting = !!boundVmId && (found.resting || []).includes(boundVmId)
  const picked = found.error ? found : withModelAllowed(found, byId, model)
  if (picked.error) {
    return { ...picked, sticky: false, boundState: boundResting ? 'resting' : undefined, candidates: [] }
  }
  const pool = picked.ids.filter((id) => !excluded?.has(id))
  if (!pool.length)
    return { error: 'candidates_exhausted', ids: [], ready: [], parked: [], sticky: false, candidates: [] }
  if (pin) {
    return {
      ...picked,
      ids: pool,
      sticky: false,
      candidates: pool.map((id) => codexAccountCandidate(byId.get(id), now, null, policy, { manualPelican })),
    }
  }
  const home =
    boundVmId && pool.includes(boundVmId) && codexAccountStatus(byId.get(boundVmId), now, policy) === 'normal'
      ? boundVmId
      : null
  const boundState = boundVmId
    ? home
      ? 'live'
      : excluded?.has(boundVmId)
        ? 'excluded'
        : boundResting
          ? 'resting'
          : 'gone'
    : null
  const hasWindowRoom = (id) => {
    if (home || !sessionKey || typeof sessionLimit?.canAccept !== 'function') return true
    const cap = codexMaxSessions(byId.get(id), policy)
    if (!cap) return true
    return sessionLimit.canAccept(id, sessionKey, { max: cap, idleMin, now }).ok !== false
  }
  const cursor = roundRobinCursor == null ? readOpenAICursor() : roundRobinCursor
  const candidates = pool.map((id) => codexAccountCandidate(byId.get(id), now, null, policy))
  const ordered = orderOpenAIAccounts(candidates, {
    strategy,
    now,
    requestIntervalMs,
    preferredAccountId: home,
    preferredOverridesWeight: true,
    roundRobinCursor: cursor,
  })
  if (!ordered.ids.length) {
    const statuses = pool.map((id) => codexAccountStatus(byId.get(id), now, policy))
    const quotaExhausted = statuses.length > 0 && statuses.every((status) => status === 'quota_exhausted')
    const retryAt = quotaExhausted ? null : rpmRetryAt(candidates, now) || holdRetryAt(candidates, now)
    return {
      error: quotaExhausted ? 'quota_exhausted' : 'capacity_unavailable',
      retryAt,
      ids: [],
      ready: [],
      parked: picked.parked || [],
      sticky: false,
      boundState,
      home,
      candidates: [],
    }
  }
  if (roundRobinCursor == null) bumpOpenAICursor()
  if (strategy === 'smart' && contextTokens >= 32000 && ordered.ids.length > 1) {
    const bands = new Map(ordered.ids.map(id => {
      const vm = byId.get(id)
      return [id, id === home ? Infinity : runway(vm, dispatchQuota(vm, policy), contextTokens, typeof replayKey === 'function' ? replayKey(vm) : replayKey, now, !rushEnabled(vm) && hasSpendableCodexCredits(vm, now))]
    }))
    ordered.ids.sort((a, b) => bands.get(b) - bands.get(a))
  }
  const preferred = []
  const overflow = []
  for (const id of ordered.ids) {
    const target = hasWindowRoom(id) ? preferred : overflow
    target.push(id)
  }
  // Stable partition after all availability checks. Priority cannot resurrect a blocked account.
  const ids = [...preferred, ...overflow]
  const priority = id => {
    const vm = byId.get(id)
    const tier = rushEnabled(vm) ? 4 : 0
    // A live primary wins its tier. Reuse an eligible backup before creating another cold thread.
    return tier + (id === home ? 2 : warmThread?.(vm) ? 1 : 0)
  }
  const priorities = new Map(ids.map(id => [id, priority(id)]))
  ids.sort((a,b) => priorities.get(b) - priorities.get(a))
  const rushFirst = rushEnabled(byId.get(ids[0]))
  const rushHome = rushEnabled(byId.get(home))
  const sticky = ordered.preferred === 'hit' && ids[0] === boundVmId
  return {
    ...picked,
    ids,
    ready: ids.filter((id) => (picked.ready || []).includes(id)),
    parked: (picked.parked || []).filter((id) => ids.includes(id)),
    sticky,
    rushFirst, rushHome,
    strategy,
    boundState,
    home,
    candidates: ids.map((id) => candidates.find((candidate) => candidate.id === id)),
  }
}

/** Preferred conversation count for a GPT slot. 0 = no preference. */
export function codexMaxSessions(vm, policy = null) {
  const n = effectiveOpenAIPolicy(vm, normalizeOpenAIQuotaPolicy(policy)).max_sessions
  return n > 0 ? Math.round(n) : 0
}

/** Earliest RPM window opening among normal slots capped only by RPM. */
function rpmRetryAt(candidates, now) {
  const times = candidates
    .filter((c) => c.status === 'normal' && c.maxRpm > 0 && c.rpmCount >= c.maxRpm && c.inFlight < c.concurrency)
    .map((c) => Number(c.rpmResetAt))
    .filter((t) => Number.isFinite(t) && t > now)
  return times.length ? Math.min(...times) : null
}

/** Earliest account failure hold among the candidates for this request. */
function holdRetryAt(candidates, now) {
  const times = candidates
    .map((candidate) => openAIAccountHold(candidate.id, now)?.until)
    .filter((until) => Number.isFinite(until) && until > now)
  return times.length ? Math.min(...times) : null
}

function withModelAllowed(picked, byId, model) {
  if (!model) return picked
  const keep = (id) => codexSlotAllowsModel(byId.get(id), model)
  const ids = picked.ids.filter(keep)
  if (!ids.length) return { error: 'model_not_allowed', ids: [], ready: [], parked: [] }
  return {
    ...picked,
    ids,
    ready: (picked.ready || []).filter(keep),
    parked: (picked.parked || []).filter(keep),
  }
}

export function isCodexFailoverError(result) {
  if (!result || result.ok === true || result.committed === true) return false
  if (accountFailureKind(result)) return true
  const status = Number(result.status) || 0
  const code = String(result.body?.error?.code || result.error_code || '')
  const message = String(result.body?.error?.message || result.error || '')
  // A request-shaped rejection will fail the same way on every seat. Do not
  // burn the pool on a content policy / invalid body / broken tool call.
  if (
    status !== 401 &&
    /content_policy|usage_policy|refusal|guard|invalid_request|tool_arguments_mismatch|upstream_protocol_error/i.test(
      `${code} ${message}`,
    )
  )
    return false
  if (result.transportError === true || status === 0) return true
  if (status === 429 || status === 401 || status === 403) return true
  // Uncommitted upstream 503 server_error is transient. The caller already
  // refused committed hops and anything that has written to the client.
  if (status === 408) return true
  if (status === 503 && /server_error|provider_error/i.test(code)) return true
  if (status === 502 && /upstream_transport|worker_transport|transport/i.test(code)) return true
  // 500/502/504 before any downstream byte are replayable on another seat.
  // A request-shaped error is not: its code names the bad body, not the seat.
  if (
    (status === 500 || status === 502 || status === 504) &&
    (code === '' || /server_error|provider_error|upstream_error|overloaded_error|internal_error/i.test(code))
  )
    return true
  return /usage_limit_reached|upstream_auth|no_credential|sticky_unavailable/.test(code)
}

export function codexQuotaWindowReason(vm, now = Date.now()) {
  const extra = extraFromSummary(vm)
  const waived = !rushEnabled(vm) && hasSpendableCodexCredits(vm, now)
  const limits = normalizeCodexLimits(extraToCodexSnapshot(extra))
  const used5 = Number(limits.used_5h_percent)
  const used7 = Number(limits.used_7d_percent)
  const reset5 = parseResetMs(limits.reset_5h_at)
  const reset7 = parseResetMs(limits.reset_7d_at)
  const live5 = vm?.client_account?.has_5h_limit !== false && used5 >= 100 && (!Number.isFinite(reset5) || reset5 > now)
  const explicitPark = parseResetMs(extra.codex_limited_until) > now
  const live7 = (!waived || explicitPark) && used7 >= 100 && (!Number.isFinite(reset7) || reset7 > now)
  if (live5) return 'quota_5h_header'
  if (live7) return 'quota_7d_header'
  if (explicitPark) return 'quota_unknown_header'
  return null
}

function codexRestrictionUntil(vm, reason, now) {
  const extra = extraFromSummary(vm)
  if (reason === 'quota_unknown_header') return parseResetMs(extra.codex_limited_until)
  const limits = normalizeCodexLimits(extraToCodexSnapshot(extra))
  const reset = parseResetMs(reason === 'quota_5h_header' ? limits.reset_5h_at : limits.reset_7d_at)
  const explicitReset = parseResetMs(extra.codex_limited_until)
  if (hasSpendableCodexCredits(vm, now) && reason === 'quota_7d_header' && explicitReset > now)
    return explicitReset
  return reset > now ? reset : now + 5 * 60_000
}

function hasQuotaRestriction(vm) {
  const reason = vm?.claude?.temp_unschedulable_reason || vm?.temp_unschedulable_reason
  return isQuotaWindowReason(reason)
}

/**
 * Extra 5h/7d writes restriction, not 调度关. Leftover quota-off
 * (not schedule_manual) restores the operator switch.
 */
export function evaluateCodexQuotaSchedule(vm, now = Date.now(), policy = null) {
  if (!vm || !isCodexVm(vm)) return { action: 'keep', reason: null }
  const hardReason = codexQuotaWindowReason(vm, now)
  const local = evaluateOpenAIQuotaGate(vm, normalizeOpenAIQuotaPolicy(policy), now)
  const windowReason = hardReason === 'quota_unknown_header' ? null : hardReason
  const reason = windowReason || local.reason || hardReason
  const leftover = isLeftoverQuotaScheduleOff(vm)
  if (reason) {
    const until = reason === local.reason ? local.until : codexRestrictionUntil(vm, reason, now)
    return { action: leftover ? 'restore' : 'restrict', reason, until }
  }
  if (policy == null && /_local$/.test(vm?.claude?.temp_unschedulable_reason || vm?.temp_unschedulable_reason || '')) {
    return { action: 'keep', reason: vm?.claude?.temp_unschedulable_reason || vm?.temp_unschedulable_reason }
  }
  if (leftover) return { action: 'enable', reason: null }
  if (hasQuotaRestriction(vm)) return { action: 'clear', reason: null }
  return { action: 'keep', reason: null }
}
