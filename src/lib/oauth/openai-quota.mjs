/**
 * Synchronize Codex quota through local notifications or the official client RPC.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeOpenAIQuotaPolicy } from '../pool/openai-quota-policy.mjs'
import { parseResetMs } from '../pool/quota-window.mjs'
import { isValidVmId } from '../vm/vm-file.mjs'
import { observeAccountFailure } from '../admin/account-health-monitor.mjs'
import { getVm, patchVmRecord, syncCodexQuotaSchedule } from '../vm/vm-registry.mjs'
import { persistCodexQuotaSnapshot } from '../vm/codex-slot.mjs'
import {
  buildCodexUsageView,
  extraToCodexSnapshot,
  normalizeCodexCredits,
  normalizeCodexLimits,
} from '../protocol/codex-usage.mjs'
import { usesOfficialNativeCodex } from '../transport/codex-native-mode.mjs'
import { callNativeAccount } from '../transport/codex-native-account.mjs'

function num(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function int(value) {
  const n = num(value)
  return n == null ? null : Math.trunc(n)
}

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() || ''
}

function windowMinutes(window = {}) {
  const seconds = num(window.limit_window_seconds ?? window.limitWindowSeconds)
  if (seconds == null) return null
  return Math.max(0, Math.round(seconds / 60))
}

function resetAtIso(window = {}, now = Date.now()) {
  const raw = window.reset_at ?? window.resetAt
  const n = num(raw)
  if (n != null && n > 0) {
    const ms = n < 1e12 ? n * 1000 : n
    return new Date(ms).toISOString()
  }
  if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) return new Date(raw).toISOString()
  const after = num(window.reset_after_seconds ?? window.resetAfterSeconds)
  if (after == null) return null
  return new Date(now + after * 1000).toISOString()
}

function pickWindow(window) {
  if (!window || typeof window !== 'object') return null
  return {
    used_percent: num(window.used_percent ?? window.usedPercent),
    reset_after_seconds: int(window.reset_after_seconds ?? window.resetAfterSeconds),
    window_minutes: windowMinutes(window),
    reset_at: resetAtIso(window),
  }
}

export function extraFromRateLimit(rateLimit = {}, now = Date.now(), has5hLimit = null) {
  const primary = pickWindow(rateLimit.primary_window || rateLimit.primaryWindow)
  const secondary = pickWindow(rateLimit.secondary_window || rateLimit.secondaryWindow)
  const extra = {
    codex_usage_updated_at: new Date(now).toISOString(),
    ...(has5hLimit != null ? { codex_has_5h_limit: has5hLimit } : {}),
  }
  for (const [role, window] of Object.entries({ primary, secondary })) {
    for (const field of ['used_percent', 'reset_after_seconds', 'window_minutes', 'reset_at'])
      extra['codex_' + role + '_' + field] = window?.[field] ?? null
  }
  const limits = normalizeCodexLimits(extraToCodexSnapshot(extra))
  extra.codex_5h_used_percent = limits.used_5h_percent
  extra.codex_7d_used_percent = limits.used_7d_percent
  extra.codex_5h_reset_after_seconds = limits.reset_5h_seconds
  extra.codex_7d_reset_after_seconds = limits.reset_7d_seconds
  extra.codex_5h_window_minutes = limits.window_5h_minutes
  extra.codex_7d_window_minutes = limits.window_7d_minutes
  extra.codex_5h_reset_at = limits.reset_5h_at
  extra.codex_7d_reset_at = limits.reset_7d_at
  return extra
}

function creditExpiresAt(row = {}) {
  return firstString(row.expires_at, row.expiresAt)
}

function creditResetType(row = {}) {
  return firstString(row.reset_type, row.resetType)
}

function creditStatus(row = {}) {
  return firstString(row.status)
}

function isCodexResetCredit(row) {
  if (!row || typeof row !== 'object') return false
  const type = creditResetType(row)
  if (type && type.toLowerCase() !== 'codex_rate_limits') return false
  const status = creditStatus(row)
  if (status && status.toLowerCase() !== 'available') return false
  return true
}

function asCreditList(value) {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object')
  return []
}

export function parseResetCreditDetails(body) {
  const empty = { available_count: 0, credits: [], list_present: false }
  if (body == null) return empty
  let raw = body
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return empty
    try {
      raw = JSON.parse(text)
    } catch {
      return empty
    }
  }
  if (Array.isArray(raw)) {
    const credits = raw
      .filter(isCodexResetCredit)
      .map((row) => ({ expires_at: creditExpiresAt(row) }))
      .filter((row) => row.expires_at)
    return { available_count: credits.length, credits, list_present: true }
  }
  if (!raw || typeof raw !== 'object') return empty
  const listed = asCreditList(raw.credits || raw.rate_limit_reset_credits || raw.items || raw.data)
  const listPresent = !!(raw.credits || raw.rate_limit_reset_credits || raw.items || raw.data)
  const filtered = listed.filter(isCodexResetCredit)
  const credits = filtered.map((row) => ({ expires_at: creditExpiresAt(row) })).filter((row) => row.expires_at)
  const counted = num(raw.available_count ?? raw.availableCount)
  return {
    available_count: counted != null && counted >= 0 ? Math.trunc(counted) : filtered.length,
    credits,
    list_present: listPresent,
  }
}

export function mergeResetCredits(usageCredits, detailCredits) {
  const usage = usageCredits && typeof usageCredits === 'object' ? usageCredits : null
  const details = detailCredits && typeof detailCredits === 'object' ? detailCredits : null
  const merged = {
    available_count: Number(usage?.available_count) || 0,
    credits: Array.isArray(usage?.credits) ? usage.credits.filter((row) => row?.expires_at) : [],
  }
  if (details) {
    if (details.list_present) merged.credits = details.credits || []
    if (details.available_count != null && Number.isFinite(Number(details.available_count))) {
      merged.available_count = Math.trunc(Number(details.available_count))
    } else if (details.list_present) {
      merged.available_count = (details.credits || []).length
    }
  }
  if (merged.available_count > 0 && !merged.credits.length && details?.credits?.length) {
    merged.credits = details.credits
  }
  return {
    available_count: Math.max(0, merged.available_count || 0),
    credits: merged.credits,
    fetched_at: new Date().toISOString(),
  }
}

export function redeemRequestId() {
  return crypto.randomUUID()
}

function fail(code, message, status = 400, extra = {}) {
  return { ok: false, error: code, message, status, ...extra }
}

function publicUsage(extra, resetCredits, credits, usagePayload = {}) {
  const view = buildCodexUsageView(extraToCodexSnapshot(extra))
  return {
    usage: view,
    quota: view.quota,
    windows: view.windows,
    reset_credits: resetCredits,
    credits,
    plan_type: usagePayload.plan_type || usagePayload.planType || null,
    email: usagePayload.email || null,
  }
}

export function readNativeAccountSnapshot(projectRoot, vmId) {
  if (!isValidVmId(vmId)) return null
  const filename = path.join(projectRoot, 'vms', vmId, 'run/codex-client-quota.json')
  try {
    const info = fs.lstatSync(filename)
    if (!info.isFile() || info.size > 1024 * 1024) return null
    const data = JSON.parse(fs.readFileSync(filename, 'utf8'))
    return Array.isArray(data?.rate_limits) ? data : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function nativeQuotaWindow(result) {
  const rows = Array.isArray(result?.rate_limits) ? result.rate_limits : []
  const valid = (row) => [row?.primary, row?.secondary].some((window) =>
    Number.isFinite(num(window?.used_percent)))
  return rows.find((row) => row?.limit_id === 'codex' && valid(row)) ?? rows.find(row => !row?.limit_id && valid(row))
}

export function persistNativeQuotaResult(projectRoot, vmId, result, policy, { fullRead = false } = {}) {
  const snapshot = nativeQuotaWindow(result)
  if (!snapshot) return null
  const vm = getVm(projectRoot, vmId)
  if (!vm) return null
  const observedAt = snapshot.observed_at ?? result.observed_at ?? Date.now()
  if (!Number.isFinite(observedAt) || observedAt > Date.now() + 5000 ||
      observedAt < (vm.client_account?.quota_observed_at || 0) ||
      observedAt < (vm.resident_protection?.login_at || 0)) return null
  const window = (value) =>
    value
      ? {
          used_percent: value.used_percent,
          limit_window_seconds: Number.isFinite(value.window_minutes) ? value.window_minutes * 60 : null,
          reset_at: value.resets_at ?? value.reset_at,
        }
      : null
  const windows = [snapshot.primary, snapshot.secondary].filter(Boolean)
  // Notifications can contain only the weekly window. Only a complete RPC
  // response can establish that a known 5h window has disappeared.
  const five = windows.find(row => row.window_minutes === 300)
  if (five && !(num(five.used_percent) != null && num(five.used_percent) >= 0)) return null
  if (!five && !fullRead && (vm.client_account?.has_5h_limit === true ||
      Number.isFinite(vm.codex?.extra?.codex_5h_used_percent))) return null
  const accountQuota = !snapshot.limit_id || snapshot.limit_id === 'codex'
  const has5hLimit = !accountQuota ? null : windows.some((row) => row.window_minutes === 300) ? true
    : windows.every((row) => row.window_minutes > 0) ? false : null
  const effectiveHas5h = has5hLimit ?? vm.client_account?.has_5h_limit ?? null
  const extra = extraFromRateLimit({
    primary_window: window(snapshot.primary),
    secondary_window: window(snapshot.secondary),
  }, observedAt, effectiveHas5h)
  // The CLI can publish an older percentage late. Keep the high-water mark
  // only for the same reset, never across a login or a confirmed redemption.
  const prior = vm.codex?.extra
  const previousTime = vm.client_account?.quota_observed_at || 0
  const resetAttempt = vm.native_reset_attempt
  const redeemed = ['reset', 'already_redeemed'].includes(resetAttempt?.outcome) &&
    Date.parse(resetAttempt.confirmed_at) > previousTime
  const reset = parseResetMs(extra.codex_5h_reset_at)
  if (!redeemed && reset > observedAt && reset === parseResetMs(prior?.codex_5h_reset_at) &&
      prior.codex_5h_used_percent > extra.codex_5h_used_percent) {
    extra.codex_5h_used_percent = prior.codex_5h_used_percent
    for (const role of ['primary', 'secondary']) {
      if (extra['codex_' + role + '_window_minutes'] === 300)
        extra['codex_' + role + '_used_percent'] = prior.codex_5h_used_percent
    }
  }
  const resetCredits = result.reset_credits == null ? null : parseResetCreditDetails(result.reset_credits)
  const credits = normalizeCodexCredits(snapshot.credits, observedAt)
  if (observedAt > previousTime || (observedAt === previousTime &&
      extra.codex_5h_used_percent > prior?.codex_5h_used_percent)) {
    const saved = persistCodexQuotaSnapshot(projectRoot, vmId, {
      extra, credits, resetCredits: result.reset_credits == null ? undefined : resetCredits,
      planType: snapshot.plan_type, policy,
      sample: accountQuota ? { ...snapshot, observed_at: observedAt, has_5h_limit: has5hLimit } : null,
    })
    if (!saved) return null
    const current = patchVmRecord(projectRoot, vmId, (row) => {
      row.client_account = {
        ...row.client_account,
        plan: snapshot.plan_type || result.plan_type || row.client_account?.plan || null,
        synced_at: Date.now(),
        quota_observed_at: observedAt,
        has_5h_limit: effectiveHas5h,
      }
    })
    if (current) syncCodexQuotaSchedule(projectRoot, current, { policy })
  }
  return { snapshot, extra, credits, resetCredits }
}

function nativeQuota(projectRoot, vmId, policy, result, source) {
  const saved = persistNativeQuotaResult(projectRoot, vmId, result, policy, {
    fullRead: source === 'official_codex_client',
  })
  if (!saved) return fail('native_quota_missing', '官方 Codex 客户端尚无额度数据', 409)
  const { snapshot, extra, credits, resetCredits } = saved
  return {
    ok: true,
    ...publicUsage(extra, resetCredits, credits, { plan_type: snapshot.plan_type }),
    source,
    observed_at: snapshot.observed_at ?? result.observed_at,
    warning: result.warning || undefined,
  }
}

const quotaReads = new Map()
const cacheMs = policy => normalizeOpenAIQuotaPolicy(policy).quota_cache_seconds * 1000
export const QUOTA_REFRESH_INTERVAL_MS = cacheMs()

export function nativeQuotaFresh(vm, now = Date.now(), policy = null) {
  const observed = vm?.client_account?.quota_observed_at
  if (!Number.isFinite(observed) || observed < (vm.resident_protection?.login_at || 0) ||
      now < observed || now - observed >= cacheMs(policy)) return false
  const extra = vm.codex?.extra
  const key = vm.client_account.has_5h_limit === false ? '7d' : '5h'
  const used = extra?.['codex_' + key + '_used_percent']
  const reset = parseResetMs(extra?.['codex_' + key + '_reset_at'])
  return Number.isFinite(used) && used >= 0 && (!Number.isFinite(reset) || reset > now)
}

export async function queryOpenaiQuota({
  projectRoot,
  vmId,
  policy = null,
  force = false,
  allowFetch = false,
  nativeCall = callNativeAccount,
} = {}) {
  const vm = getVm(projectRoot, vmId)
  if (!usesOfficialNativeCodex(vm))
    return fail('official_client_required', '额度必须由官方 Codex 客户端读取', 409)

  const key = path.join(projectRoot, vmId)
  const handleFailure = (error) => {
    if (error.status === 401 || error.code === 'login_required')
      observeAccountFailure(projectRoot, vmId, { status: 401 })
    return fail(error.code || 'native_quota_failed', 'Codex 客户端额度操作失败', error.status || 502)
  }
  if (!force) {
    try {
      const local = readNativeAccountSnapshot(projectRoot, vmId)
      const observed = nativeQuotaWindow(local)?.observed_at ?? local?.observed_at
      const age = Date.now() - observed
      if (!allowFetch || (nativeQuotaWindow(local) && age >= 0 && age < cacheMs(policy) &&
          observed >= Math.max(vm.resident_protection?.login_at || 0, vm.client_account?.quota_observed_at || 0))) {
        const cachedResult = nativeQuota(projectRoot, vmId, policy, local, 'official_codex_client_snapshot')
        if (cachedResult.ok || !allowFetch) return cachedResult
      }
    } catch (error) {
      if (!allowFetch) return handleFailure(error)
    }
  }

  const receipt = vm.browser_login_receipt
  const cached = quotaReads.get(key)
  const previous = cached?.receipt === receipt ? cached : null
  if (previous?.pending) return previous.pending
  const entry = { receipt }
  entry.pending = Promise.resolve().then(async () => {
    try {
      const quota = await nativeCall({ projectRoot, vmId, operation: 'quota_read' })
      if (getVm(projectRoot, vmId)?.browser_login_receipt !== receipt)
        return fail('native_quota_account_changed', '账号已重新登录，请刷新额度', 409)
      return nativeQuota(projectRoot, vmId, policy, quota, 'official_codex_client')
    } catch (error) {
      return handleFailure(error)
    } finally {
      if (quotaReads.get(key) === entry) quotaReads.delete(key)
    }
  })
  quotaReads.set(key, entry)
  return entry.pending
}

export async function resetOpenaiQuota({
  projectRoot,
  vmId,
  policy = null,
  nativeCall = callNativeAccount,
  idempotencyKey,
} = {}) {
  if (usesOfficialNativeCodex(getVm(projectRoot, vmId))) {
    if (
      idempotencyKey !== undefined &&
      (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200)
    )
      return fail('invalid_idempotency_key', '重置卡幂等键无效', 400)
    try {
      const previous = getVm(projectRoot, vmId)?.native_reset_attempt
      if (previous?.status === 'pending' && idempotencyKey && previous.key !== idempotencyKey)
        return fail('native_reset_pending', '上次重置卡操作结果未确认，请复用原幂等键查询', 409)
      const key = previous?.status === 'pending' ? previous.key : idempotencyKey || redeemRequestId()
      patchVmRecord(projectRoot, vmId, {
        native_reset_attempt: { key, status: 'pending', created_at: new Date().toISOString() },
      })
      const startedAt = Date.now()
      const result = await nativeCall({
        projectRoot,
        vmId,
        operation: 'credits_consume',
        idempotency_key: key,
      })
      if (!['reset', 'already_redeemed', 'no_credit', 'nothing_to_reset'].includes(result.code))
        return fail('native_reset_unconfirmed', 'Codex 客户端重置结果未确认，请使用原幂等键重试', 502)
      patchVmRecord(projectRoot, vmId, {
        native_reset_attempt: {
          key,
          status: 'confirmed',
          outcome: result.code,
          confirmed_at: new Date().toISOString(),
        },
      })
      if (!['reset', 'already_redeemed'].includes(result.code))
        return fail(
          result.code || 'native_reset_rejected',
          result.code === 'no_credit' ? '没有可用的重置卡' : '当前无需重置额度',
          409,
        )
      quotaReads.delete(path.join(projectRoot, vmId))
      patchVmRecord(projectRoot, vmId, (vm) => {
        if (vm.codex) delete vm.codex.reset_credits
      })
      // The redemption result is authoritative. A later notification updates the view.
      const after = Number(readNativeAccountSnapshot(projectRoot, vmId)?.observed_at) > startedAt
        ? nativeQuota(projectRoot, vmId, policy, readNativeAccountSnapshot(projectRoot, vmId), 'official_codex_client_snapshot')
        : null
      return {
        ok: true,
        ...(after?.ok ? after : { warning: 'reset_credit_cache_refresh_failed' }),
        code: result.code,
        windows_reset: result.windows_reset,
        source: 'official_codex_client',
      }
    } catch (error) {
      if (error.status === 401 || error.code === 'login_required')
        observeAccountFailure(projectRoot, vmId, { status: 401 })
      return fail(error.code || 'native_reset_failed', 'Codex 客户端重置卡操作失败', error.status || 502)
    }
  }
  return fail('official_client_required', '重置卡必须由官方 Codex 客户端操作', 409)
}
