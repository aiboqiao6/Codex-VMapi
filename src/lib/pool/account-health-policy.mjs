import { rushEnabled } from './codex-dispatch.mjs'
/** Shared account-test policy. A failed request is never itself a quality verdict. */
export const DEFAULT_PELICAN_PROMPT =
  '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要有任何限制'

export const ACCOUNT_TESTING_DEFAULTS = Object.freeze({
  enabled: true,
  prompt: DEFAULT_PELICAN_PROMPT,
  model: '',
  reasoning_effort: 'high',
  retest_interval_hours: 48,
  error_retry_minutes: 60,
  notification_cooldown_seconds: 300,
})

const object = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})
const emergencyGuards = new Map()
export const setEmergencyAccountGuard = (vmId, state) => emergencyGuards.set(vmId, state)
export const clearEmergencyAccountGuard = (vmId) => emergencyGuards.delete(vmId)
export const accountHealthOf = (vm) => emergencyGuards.get(vm?.id) || vm?.account_health || null
export function reauthorizationProtectionUntil(vm) {
  const state = accountHealthOf(vm)
  return state?.trigger === 'reauthorization' && state.status === 'testing'
    ? Date.parse(state.next_test_at || '') || 0
    : 0
}

const bounded = (value, fallback, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : fallback

export function normalizeAccountTesting(raw = {}) {
  const src = object(raw)
  return {
    enabled: src.enabled !== false,
    prompt:
      typeof src.prompt === 'string' && src.prompt.trim() && src.prompt.length <= 16000
        ? src.prompt.trim()
        : DEFAULT_PELICAN_PROMPT,
    model: typeof src.model === 'string' ? src.model.trim().slice(0, 200) : '',
    reasoning_effort: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(src.reasoning_effort)
      ? src.reasoning_effort
      : 'high',
    retest_interval_hours: bounded(src.retest_interval_hours, 48, 0.1, 8760),
    error_retry_minutes: bounded(src.error_retry_minutes, 60, 1, 10080),
    notification_cooldown_seconds: bounded(src.notification_cooldown_seconds, 300, 10, 86400),
  }
}

export function validateAccountTesting(raw) {
  const src = object(raw)
  if (src !== raw) throw new TypeError('account_testing 必须是对象')
  const normalized = normalizeAccountTesting(src)
  for (const [key, value] of Object.entries(src)) {
    if (!(key in ACCOUNT_TESTING_DEFAULTS)) throw new TypeError(`account_testing.${key} 不支持`)
    if (typeof value !== typeof ACCOUNT_TESTING_DEFAULTS[key] || normalized[key] !== value) {
      throw new TypeError(`account_testing.${key} 无效`)
    }
  }
  return normalized
}

export function accountFailureKind(result) {
  if (!result || result.ok === true) return null
  const error = result.body?.error || result.body?.response?.error || result.error || {}
  const text = `${error.code || result.error_code || ''} ${error.message || result.message || (typeof error === 'string' ? error : '')}`
  if (
    result.transportError === true ||
    /ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network|transport|timed? ?out/i.test(text)
  )
    return null
  const info = error.codexErrorInfo || error.codex_error_info
  if (info === 'serverOverloaded' || /(?:^|[^a-z])server_?overloaded(?:$|[^a-z])/i.test(text)) return 'overloaded'
  if (/Our servers are currently overloaded\.\s*Please try again later\./i.test(text)) return 'overloaded'
  if (
    /invalid_grant|refresh_token_reused|refresh_token_invalid|refresh_token_expired|token_revoked|oauth_revoked|session_expired/i.test(
      text,
    )
  )
    return 'login_required'
  if (Number(result.status) === 401) return 'login_required'
  return null
}

// Only inference may skip delayed local checks. Keep the health record and review jobs intact.
export function admissionHealthBlocked(vm, now = Date.now()) {
  const health = accountHealthOf(vm)
  if (rushEnabled(vm) && Date.parse(health?.next_test_at || '') > now &&
      ((health.status === 'testing' && health.trigger === 'reauthorization') ||
       (health.status === 'review_required' && health.trigger === 'test_failure' && health.failure_kind === 'overloaded')))
    return false
  return accountHealthBlocked(vm)
}

export function accountHealthBlocked(vm) {
  return ['testing', 'degraded', 'login_required', 'review_required'].includes(accountHealthOf(vm)?.status)
}
