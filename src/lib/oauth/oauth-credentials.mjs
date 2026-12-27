import fs from 'node:fs'
import { atomicWriteJson } from '../vm/vm-file.mjs'
export const REFRESH_SKEW_MS = 5 * 60 * 1000

export const SENSITIVE_CREDENTIAL_KEYS = [
  'access_token',
  'refresh_token',
  'session_key',
  'accessToken',
  'refreshToken',
  'sessionKey',
  'id_token',
  'idToken',
  'api_key',
  'apiKey',
]

export function expiresAtToMs(expiresAt) {
  const n = Number(expiresAt) || 0
  if (!n) return 0
  return n < 10_000_000_000 ? n * 1000 : n
}

export function needsRefresh(expiresAt, now = Date.now(), skewMs = REFRESH_SKEW_MS) {
  const ms = expiresAtToMs(expiresAt)
  if (!ms) return true
  return ms - now <= skewMs
}

export function isFullyExpired(expiresAt, now = Date.now()) {
  const ms = expiresAtToMs(expiresAt)
  if (!ms) return true
  return ms <= now
}

export function hasAccessPresence(credential = {}) {
  return !!(
    credential.has_access ||
    credential.has_api_key ||
    credential.access_token ||
    credential.accessToken ||
    credential.api_key ||
    credential.apiKey
  )
}

export function hasRefreshPresence(credential = {}) {
  return !!(credential.has_refresh || credential.refresh_token || credential.refreshToken)
}

export function hasCredentialPresence(credential = {}) {
  return hasAccessPresence(credential) || hasRefreshPresence(credential)
}

export function stripCredentialSecrets(credential = {}) {
  const out = { ...credential }
  for (const key of SENSITIVE_CREDENTIAL_KEYS) delete out[key]
  return out
}

function slotIndexFromText(value) {
  const s = String(value || '')
  const m = s.match(/^vm-(\d+)$/i) || s.match(/^0*(\d+)$/)
  return m ? Number(m[1]) : null
}

/** Container --user. Non-numeric ids share index 1, matching socksUidFor. */
export function slotRuntimeOwner(vm) {
  const n = slotIndexFromText(vm?.id) || slotIndexFromText(vm?.name) || 1
  const base = Number(process.env.KIN_VM_UID_BASE || 10000)
  const gid = Number(process.env.KIN_VM_GID || 987)
  return {
    uid: (Number.isFinite(base) ? base : 10000) + n,
    gid: Number.isFinite(gid) ? gid : 987,
  }
}

/** Best-effort. Non-root tests cannot chown; the write must still publish. */
export function chownSlotRuntimeFile(filePath, vm) {
  if (!filePath || !vm?.id) return false
  const { uid, gid } = slotRuntimeOwner(vm)
  try {
    const st = fs.statSync(filePath)
    if (st.uid === uid && st.gid === gid) return false
    fs.chownSync(filePath, uid, gid)
    return true
  } catch {
    return false
  }
}

/**
 * Temp + rename drops the previous inode. chown the temp first so the
 * published 0600 file is already the slot uid. Otherwise kin-kernel
 * (container PID 1) gets EACCES and docker --restart loops.
 */
export function replaceSlotOwnedFile(filePath, body, vm) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tempPath, body, { mode: 0o600 })
    chownSlotRuntimeFile(tempPath, vm)
    fs.renameSync(tempPath, filePath)
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true })
    } catch {}
    throw error
  }
}

export function slotUidGidFromHomeDir(homeDir) {
  const id = String(homeDir || '')
    .replace(/\\/g, '/')
    .match(/\/([^/]+)\/cli-home\/?$/i)?.[1]
  if (!id) return null
  return slotRuntimeOwner({ id })
}

function isQuotaParkReason(reason) {
  return /^quota_(5h|7d|unknown)|account_quota_exhausted|^rate_limited$/i.test(String(reason || ''))
}

/** Quota / 429 / account cooldown: same temp_unschedulable_* store as auth park. */
export function markVmRestriction(vmPath, { until, reason } = {}) {
  if (!vmPath || !fs.existsSync(vmPath)) return null
  const vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
  const untilMs = Number(until) || 0
  if (untilMs > Date.now()) {
    vm.temp_unschedulable_until = untilMs
  }
  const why = reason || 'restricted'
  vm.temp_unschedulable_reason = why
  vm.updated_at = new Date().toISOString()
  atomicWriteJson(vmPath, vm)
  return vm
}

/** Drop quota/429 restriction only. Auth parks stay. */
export function clearVmQuotaRestriction(vmPath) {
  if (!vmPath || !fs.existsSync(vmPath)) return null
  const vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
  const reason = vm.temp_unschedulable_reason
  if (!isQuotaParkReason(reason)) return vm
  delete vm.temp_unschedulable_until
  delete vm.temp_unschedulable_reason
  vm.updated_at = new Date().toISOString()
  atomicWriteJson(vmPath, vm)
  return vm
}

function isRecoverableCooldownReason(reason) {
  const text = String(reason || '')
  if (!text) return true
  if (/oauth_revoked|oauth_invalid_grant|invalid_grant|token has been revoked|credential_refresh_failed/i.test(text)) {
    return false
  }
  return true
}

/** Operator recovery: drop quota, RPM, and provider cooldown. Dead grants stay parked. */
export function clearRecoverableVmCooldown(vmPath) {
  if (!vmPath || !fs.existsSync(vmPath)) return null
  const vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
  const reason = vm.temp_unschedulable_reason
  if (!isRecoverableCooldownReason(reason)) return vm
  delete vm.temp_unschedulable_until
  delete vm.temp_unschedulable_reason
  vm.updated_at = new Date().toISOString()
  atomicWriteJson(vmPath, vm)
  return vm
}
