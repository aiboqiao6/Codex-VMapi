import { rushEnabled } from './codex-dispatch.mjs'
import { accountHealthOf, reauthorizationProtectionUntil } from './account-health-policy.mjs'
import { effectiveOpenAIPolicy, normalizeOpenAIQuotaPolicy } from './openai-quota-policy.mjs'
import { parseResetMs } from './quota-window.mjs'

const HOUR = 3_600_000
export const ACCOUNT_PROTECTION_MS = normalizeOpenAIQuotaPolicy().login_protection_minutes * 60_000
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
const toMinute = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))

function recordedLoginAt(protection) {
  // The old login-specific hold recorded its starting time as until minus one hour.
  return protection?.login_at ||
    (protection?.reason === 'new_login' && Number.isFinite(protection.until) ? protection.until - HOUR : 0)
}

/** Record the upstream reset timestamp, not a derived local deadline. */
export function protectionTransition(previous, sample, now, policy) {
  if (!sample) return previous ?? null
  const observedAt = Number.isFinite(sample.observed_at) ? sample.observed_at : now
  if (observedAt < recordedLoginAt(previous)) return previous ?? null
  if (sample.has_5h_limit === false) {
    if (!previous?.reached_5h_reset_at && !previous?.previous_5h_reset_at) return previous ?? null
    const remaining = { ...previous }
    delete remaining.reached_5h_reset_at
    delete remaining.previous_5h_reset_at
    return remaining
  }
  const quota = normalizeOpenAIQuotaPolicy(policy)
  if (!quota.reset_protection_enabled) return previous ?? null
  const clearedAt = previous?.cleared_at || 0
  if (observedAt <= clearedAt) return previous ?? null
  const armedReset = previous?.reached_5h_reset_at || 0
  const fiveHour = [sample.primary, sample.secondary].find((window) => window?.window_minutes === 300)
  const resetsAt = parseResetMs(fiveHour?.resets_at ?? fiveHour?.reset_at)
  if (!Number.isFinite(fiveHour?.used_percent) || fiveHour.used_percent < quota.reset_threshold_percent ||
      !(resetsAt > observedAt) || resetsAt <= armedReset) return previous ?? null
  const state = { ...previous, reached_5h_reset_at: resetsAt }
  if (armedReset > clearedAt && armedReset <= observedAt && armedReset + quota.reset_protection_minutes * 60_000 > now)
    state.previous_5h_reset_at = armedReset
  return state
}

// Preserve login_at: quota observations from before this login must still be rejected.
// An explicit recovery applies only to this login; automatic health changes do not waive it.
export function releaseLoginProtection(protection, now = Date.now()) {
  const login = recordedLoginAt(protection)
  return login > 0 ? { ...protection, login_cleared_at: now } : protection
}

export function clearResidentProtection(protection, now = Date.now()) {
  if (!protection) return null
  return {
    ...protection,
    cleared_at: Math.max(protection.cleared_at || 0, protection.reached_5h_reset_at || 0, now),
  }
}

export function applyResidentProtectionSample(vm, sample, now, policy) {
  const protection = protectionTransition(vm.resident_protection, sample, now, policy)
  vm.resident_protection = accountHealthOf(vm)?.status === 'degraded'
    ? clearResidentProtection(protection, now)
    : protection
}

export function markResidentAccountLogin(vm, now = Date.now()) {
  vm.resident_protection = { login_at: now }
  if (accountHealthOf(vm)?.status === 'degraded') vm.resident_protection.cleared_at = now
  vm.client_account = null
  delete vm.codex_catalog
  if (vm.codex)
    for (const field of ['extra', 'usage', 'credits', 'reset_credits', 'plan_type'])
      delete vm.codex[field]
}

export function residentProtectionUntil(vm, now = Date.now(), policy = null) {
  const quota = normalizeOpenAIQuotaPolicy(policy ?? vm?.quota_policy)
  const protection = vm?.resident_protection
  const clearedAt = protection?.cleared_at || 0
  const login = recordedLoginAt(protection)
  const loginEnd = Math.max(
    reauthorizationProtectionUntil(vm),
    quota.login_protection_enabled && login > 0 && login <= now && (protection?.login_cleared_at || 0) < login ? login + quota.login_protection_minutes * 60_000 : 0,
  )
  if (!quota.reset_protection_enabled || accountHealthOf(vm)?.status === 'degraded' || vm?.client_account?.has_5h_limit === false) return loginEnd
  const resets = [protection?.reached_5h_reset_at, protection?.previous_5h_reset_at]
  const latestReset = Math.max(0, ...resets.filter((at) => at > clearedAt && at <= now))
  return Math.max(loginEnd, latestReset ? latestReset + quota.reset_protection_minutes * 60_000 : 0)
}

export function permanentManualCooldown(vm) {
  return vm?.manual_cooldown?.reason === 'manual' && vm.manual_cooldown.until === null
}

export function residentCooldownUntil(vm, now = Date.now(), policy = null) {
  if (vm?.maintenance) return Infinity
  if (rushEnabled(vm)) return /429|rate_limit/.test(vm?.manual_cooldown?.reason || '') ? vm.manual_cooldown.until || 0 : 0
  if (permanentManualCooldown(vm)) return Infinity
  return Math.max(residentProtectionUntil(vm, now, policy), vm?.manual_cooldown?.until || 0)
}

export function residentCooldownActive(vm, now = Date.now(), policy = null) {
  return residentCooldownUntil(vm, now, policy) > now
}

/** Reserve at most one seat across multiple accounts, without discarding a small pool. */
export function recommendedConcurrency(capacities) {
  const eligible = capacities.filter((capacity) => Number.isFinite(capacity) && capacity > 0)
  const total = Math.floor(eligible.reduce((sum, capacity) => sum + capacity, 0))
  return eligible.length > 1 && total > 1 ? total - 1 : total
}

/** Convert observed subscription fractions into historical API-equivalent USD. */
export function estimateResidentCapacity(vms, {
  now, policy, usage = [], calibrationAccounts = vms, usdPerBusyHour = null, minutesPerRequest = null,
}) {
  const quota = normalizeOpenAIQuotaPolicy(policy)
  const byVm = new Map(usage.map((row) => [row.vm_id, row]))
  const planBudgets = new Map()
  const windowsOf = (vm) => {
    const ledger = byVm.get(vm.id)
    const plan = [vm.plan_type, vm.client_account?.plan, vm.chatgpt_plan_type]
      .find((value) => typeof value === 'string' && value.trim())?.trim().toLowerCase()
    return [['5h', 5], ['7d', 168]].flatMap(([key, hours]) => {
      if (key === '5h' && vm.client_account?.has_5h_limit === false) return []
      const used = vm['utilization_' + key]
      const resetAt = parseResetMs(vm['reset_' + key])
      if (!Number.isFinite(used) || used < 0 || (Number.isFinite(resetAt) && resetAt <= now)) return []
      const cost = ledger?.['window_' + key + '_cost']
      const full = used > 0 && cost > 0 ? cost / used : null
      return [{
        planWindow: plan ? plan + ':' + key : null, hours, used, full,
        limit: rushEnabled(vm) ? 1 : quota['limit_' + key],
        hoursToReset: Number.isFinite(resetAt) ? Math.min(hours, (resetAt - now) / HOUR) : hours,
      }]
    })
  }
  // Calibrate each window independently, including accounts temporarily outside the pool.
  for (const vm of calibrationAccounts) {
    for (const { planWindow, full } of windowsOf(vm)) {
      if (planWindow && Number.isFinite(full) && full > 0) {
        const samples = planBudgets.get(planWindow) || []
        samples.push(full)
        planBudgets.set(planWindow, samples)
      }
    }
  }

  // A single partial ledger must not determine the budget of every account on the plan.
  for (const [key, samples] of planBudgets) {
    samples.sort((a,b) => a-b)
    planBudgets.set(key, samples[Math.floor((samples.length - 1) / 2)])
  }
  const capacities = []
  const amounts = []
  let measured = 0
  let canTrial = false
  for (const vm of vms) {
    const ledger = byVm.get(vm.id)
    const windows = windowsOf(vm)
    const budgets = windows.flatMap(({ planWindow, hours, limit, used, full, hoursToReset }) => {
      const budget = full ?? planBudgets.get(planWindow)
      if (!Number.isFinite(budget) || budget <= 0) return []
      const remaining = Math.max(0, (limit - used) * budget - (ledger?.unobserved_cost || 0))
      return [{
        remaining, hourly: Math.min(budget * limit / hours, remaining / hoursToReset),
      }]
    })
    if (budgets.length) amounts.push(Math.min(...budgets.map((budget) => budget.remaining)))
    if (!budgets.length || budgets.length < windows.length || !(usdPerBusyHour > 0)) continue
    measured++
    const requestCost = usdPerBusyHour * minutesPerRequest / 60
    if (requestCost > 0 && budgets.every((budget) => budget.remaining >= requestCost)) canTrial = true
    const limits = effectiveOpenAIPolicy(vm, quota)
    // The monitor already filtered accounts outside their active hours.
    capacities.push(Math.min(
      limits.max_concurrency,
      requestCost > 0 ? Math.floor(Math.min(...budgets.map(b => b.remaining)) / requestCost) : Infinity,
      limits.max_rpm && minutesPerRequest > 0 ? limits.max_rpm * minutesPerRequest : Infinity,
      ...budgets.map((budget) => budget.hourly / usdPerBusyHour),
    ))
  }

  const recommended = measured ? recommendedConcurrency(capacities) : Number(vms.length > 0)
  return {
    recommended,
    trial_concurrency: recommended === 0 && canTrial ? 1 : null,
    eligible_accounts: vms.length,
    estimated_accounts: amounts.length,
    available_usd: amounts.length ? amounts.reduce((sum, amount) => sum + amount, 0) : null,
    estimate_status: !vms.length ? 'unavailable' : !measured ? 'insufficient_data'
      : measured < vms.length ? 'partial' : 'estimated',
  }
}

export function normalizeMessageSchedule(value) {
  if (value?.enabled === false) return { enabled: false }
  const { enabled, timezone, model, effort, interval_minutes, windows, prompt = 'hello' } = value || {}
  if (enabled !== true || typeof timezone !== 'string' || timezone.length > 100 ||
      typeof model !== 'string' || !model.trim() || model.length > 200 ||
      !efforts.has(effort) || !Number.isInteger(interval_minutes) || interval_minutes < 1 || interval_minutes > 1440 ||
      typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000 ||
      !Array.isArray(windows) || windows.length < 1 || windows.length > 48 ||
      windows.some((w) => !clockPattern.test(w?.start) || !clockPattern.test(w?.end) || w.start === w.end))
    throw new TypeError('请检查模型、思考强度、消息、时间段与发送间隔')
  new Intl.DateTimeFormat('en', { timeZone: timezone })
  return { enabled, timezone, model: model.trim(), effort, interval_minutes, prompt: prompt.trim(),
    windows: windows.map(({ start, end }) => ({ start, end })) }
}

/** Resolve the effective schedule. Saved preferences are dormant outside degraded cooldown. */
export function residentMessageSchedule(vm, defaultModel = '') {
  if (accountHealthOf(vm)?.status !== 'degraded') return null
  return vm.message_schedule ?? {
    enabled: true, timezone: 'Asia/Shanghai', model: defaultModel,
    effort: 'medium', prompt: 'hello', interval_minutes: 30,
    windows: [{ start: '14:00', end: '18:00' }],
  }
}

export function scheduledMinute(schedule, date) {
  if (!schedule?.enabled) return false
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: schedule.timezone,
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
  const minute = toMinute(clock)
  return schedule.windows.some(({ start, end }) => {
    const from = toMinute(start), to = toMinute(end)
    const offset = (minute - from + 1440) % 1440
    return offset < (to - from + 1440) % 1440 && offset % schedule.interval_minutes === 0
  })
}
