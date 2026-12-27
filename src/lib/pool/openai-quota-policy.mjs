import { dispatchQuota, rushEnabled } from './codex-dispatch.mjs'
/**
 * OpenAI/Codex scheduling policy.
 *
 * This module is deliberately independent from Claude tier policy.  The
 * resolver is used by config, admission, persistence and panel projections so
 * a value cannot silently acquire a different meaning at another boundary.
 */
import { buildCodexUsageView, hasSpendableCodexCredits } from '../protocol/codex-usage.mjs'
import { parseResetMs } from './quota-window.mjs'

export const OPENAI_MAX_5H_FRACTION = 0.95

export const OPENAI_QUOTA_DEFAULTS = Object.freeze({
  limit_5h: 0.95,
  limit_7d: 1,
  login_protection_enabled: true,
  login_protection_minutes: 180,
  reset_protection_enabled: true,
  reset_threshold_percent: 70,
  reset_protection_minutes: 300,
  near_limit_points: 5,
  near_limit_concurrency: 1,
  quota_cache_seconds: 60,
  sync_interval_seconds: 60,
  weekly_credits_enabled: true,
  credit_cache_minutes: 10,
  rate_limit_seconds: 60,
  max_concurrency: 2,
  max_rpm: 0,
  max_sessions: 0,
})

export const OPENAI_QUOTA_LIMITS = Object.freeze({
  limit_5h: { min: 0.3, max: OPENAI_MAX_5H_FRACTION },
  limit_7d: { min: 0.3, max: 1 },
  login_protection_minutes: { min: 1, max: 10080 },
  reset_threshold_percent: { min: 1, max: 100 },
  reset_protection_minutes: { min: 1, max: 10080 },
  near_limit_points: { min: 0, max: 30 },
  near_limit_concurrency: { min: 1, max: 256 },
  quota_cache_seconds: { min: 5, max: 600 },
  sync_interval_seconds: { min: 10, max: 3600 },
  credit_cache_minutes: { min: 1, max: 60 },
  rate_limit_seconds: { min: 1, max: 86400 },
  max_concurrency: { min: 1, max: 256 },
  max_rpm: { min: 0, max: 1_000_000 },
  max_sessions: { min: 0, max: 256 },
})

const FIELDS = Object.keys(OPENAI_QUOTA_DEFAULTS)

function finite(value) {
  if (value == null || value === '' || typeof value !== 'number') return null
  return Number.isFinite(value) ? value : null
}

function integer(value) {
  const n = finite(value)
  return n != null && Number.isInteger(n) ? n : null
}

function normalizedValue(key, value, { strict = false } = {}) {
  if (typeof OPENAI_QUOTA_DEFAULTS[key] === 'boolean') {
    if (typeof value === 'boolean') return value
    if (strict) throw new TypeError(`codex.quota.${key} must be a boolean`)
    return OPENAI_QUOTA_DEFAULTS[key]
  }
  const limits = OPENAI_QUOTA_LIMITS[key]
  const n = key === 'limit_5h' || key === 'limit_7d' ? finite(value) : integer(value)
  if (n == null) {
    if (strict)
      throw new TypeError(`codex.quota.${key} must be ${key.startsWith('limit_') ? 'a number' : 'an integer'}`)
    return OPENAI_QUOTA_DEFAULTS[key]
  }
  if (n < limits.min || n > limits.max) {
    if (strict) {
      throw new RangeError(`codex.quota.${key} must be between ${limits.min} and ${limits.max}`)
    }
    return Math.min(limits.max, Math.max(limits.min, n))
  }
  return n
}

export function normalizeOpenAIQuotaPolicy(raw = {}, { strict = false } = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const key of FIELDS) {
    if (strict && Object.prototype.hasOwnProperty.call(source, key))
      out[key] = normalizedValue(key, source[key], { strict })
    else out[key] = normalizedValue(key, source[key] ?? OPENAI_QUOTA_DEFAULTS[key], { strict: false })
  }
  return out
}

export function validateOpenAIQuotaPatch(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('codex.quota must be an object')
  }
  const out = {}
  for (const key of Object.keys(raw)) {
    if (!FIELDS.includes(key)) throw new TypeError(`codex.quota.${key} is not supported`)
    out[key] = normalizedValue(key, raw[key], { strict: true })
  }
  return out
}

export function mergeOpenAIQuotaPolicy(current, patch) {
  return normalizeOpenAIQuotaPolicy({
    ...normalizeOpenAIQuotaPolicy(current),
    ...validateOpenAIQuotaPatch(patch),
  })
}

export function openAIConcurrencyOf(vm, policy = OPENAI_QUOTA_DEFAULTS) {
  const raw = vm?.policy?.maxConcurrency ?? vm?.max_concurrency
  const own = vm?.policy?.concurrencyOverride ?? vm?.concurrency_override ?? vm?.max_concurrency_override
  if (own !== false && Number.isInteger(raw) && raw >= 0) return raw || 2
  return normalizeOpenAIQuotaPolicy(policy).max_concurrency
}

export function openAIRpmOf(vm, policy = OPENAI_QUOTA_DEFAULTS) {
  const raw = vm?.policy?.maxRpm ?? vm?.max_rpm
  const own = vm?.policy?.rpmOverride ?? vm?.rpm_override ?? vm?.max_rpm_override
  if (own !== false && Number.isInteger(raw) && raw >= 0) return raw
  return normalizeOpenAIQuotaPolicy(policy).max_rpm
}

export function openAISessionsOf(vm, policy = OPENAI_QUOTA_DEFAULTS) {
  const raw = vm?.policy?.maxSessions ?? vm?.max_sessions
  const own = vm?.policy?.sessionsOverride ?? vm?.max_sessions_override
  if (own !== false && Number.isInteger(raw) && raw >= 0) return raw
  return normalizeOpenAIQuotaPolicy(policy).max_sessions
}

// Use the same margin for candidate ranking, forced refresh and final admission.
export function nearFiveHourLimit(vm, policy) {
  const quota = dispatchQuota(vm, normalizeOpenAIQuotaPolicy(policy))
  const used = vm?.codex?.extra?.codex_5h_used_percent ?? (vm?.utilization_5h ?? NaN) * 100
  return quota.near_limit_points > 0 && vm?.client_account?.has_5h_limit !== false &&
    vm?.codex?.extra?.codex_has_5h_limit !== false && Number.isFinite(used) &&
    used >= quota.limit_5h * 100 - quota.near_limit_points
}

export function weeklyCreditsAvailable(vm, now, policy) {
  const quota = normalizeOpenAIQuotaPolicy(policy)
  return quota.weekly_credits_enabled && !rushEnabled(vm) &&
    hasSpendableCodexCredits(vm, now, quota.credit_cache_minutes * 60_000)
}

const OPEN_GATE = Object.freeze({ limited: false, reason: null, window: null, used: null, limit: null, until: null })

export function evaluateOpenAIQuotaGate(vm, policy = OPENAI_QUOTA_DEFAULTS, now = Date.now()) {
  const credits = weeklyCreditsAvailable(vm, now, policy)
  const effective = dispatchQuota(vm, normalizeOpenAIQuotaPolicy(policy))
  const extra = vm?.codex?.extra || vm?.codex_extra || {}
  const stored = vm?.codex_usage || vm?.codex?.usage || {}
  const usage = Object.keys(extra).length
    ? buildCodexUsageView(extra).quota
    : stored.quota || buildCodexUsageView(stored).quota
  for (const key of ['5h', '7d']) {
    // Credits never waive the operator's five-hour safety stop.
    if (key === '7d' && credits) continue
    if (key === '5h' && (vm?.client_account?.has_5h_limit === false ||
      extra.codex_has_5h_limit === false || stored.snapshot?.has_5h_limit === false)) continue
    const window = stored.windows?.find?.((item) => item.id === key)
    const windowPercent = finite(window?.used_percent)
    const used = finite(usage[`utilization_${key}`] ?? (windowPercent == null ? vm?.[`utilization_${key}`] : windowPercent / 100))
    const reset = parseResetMs(usage[`reset_${key}`] ?? window?.reset_at ?? vm?.[`reset_${key}`])
    const limit = effective[`limit_${key}`]
    if (used == null || (Number.isFinite(reset) && reset <= now) || used < limit) continue
    return { limited: true, reason: `quota_${key}_local`, window: key, used, limit, until: Number.isFinite(reset) ? reset : null }
  }
  return OPEN_GATE
}

export function effectiveOpenAIPolicy(vm, globalPolicy = OPENAI_QUOTA_DEFAULTS) {
  const policy = normalizeOpenAIQuotaPolicy(globalPolicy)
  return {
    max_concurrency: openAIConcurrencyOf(vm, policy),
    max_rpm: openAIRpmOf(vm, policy),
    max_sessions: openAISessionsOf(vm, policy),
    concurrency_override:
      vm?.policy?.concurrencyOverride === true ||
      vm?.max_concurrency_override === true ||
      vm?.concurrency_override === true ||
      (vm?.policy?.concurrencyOverride == null &&
        Number.isInteger(vm?.policy?.maxConcurrency) &&
        vm.policy.maxConcurrency > 0 &&
        vm.policy.maxConcurrency !== policy.max_concurrency),
    rpm_override:
      vm?.policy?.rpmOverride === true ||
      vm?.max_rpm_override === true ||
      vm?.rpm_override === true ||
      (vm?.policy?.rpmOverride == null && Number.isInteger(vm?.policy?.maxRpm) && vm.policy.maxRpm !== policy.max_rpm),
    sessions_override:
      vm?.policy?.sessionsOverride === true ||
      vm?.max_sessions_override === true ||
      (vm?.policy?.sessionsOverride == null && Number.isInteger(vm?.policy?.maxSessions) && vm.policy.maxSessions > 0),
  }
}
