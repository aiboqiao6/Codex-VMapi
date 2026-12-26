import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson, isValidVmId } from '../vm/vm-file.mjs'

const alertFile = (root) => path.join(root, 'data', 'account-alerts.json')
const unavailableCodes = new Set([
  'no_codex_vm',
  'no_vm',
  'vm_pool_unavailable',
  'pool_unavailable',
  'quota_exhausted',
  'no_available_accounts',
  'no_eligible_accounts',
  'account_pool_exhausted',
  'api_pool_exhausted',
  'pool_overloaded',
  'pool_rate_limited',
  'pool_wait_queue_full',
  'pool_queue_timeout',
])
export const isNoAvailableAccountError = (code) => unavailableCodes.has(code)

export function readAccountAlerts(root) {
  try {
    const items = JSON.parse(fs.readFileSync(alertFile(root), 'utf8'))
    if (!Array.isArray(items)) throw new TypeError('invalid account alert history')
    return items
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

/** Failure to notify never changes the HTTP response or account admission decision. */
export function recordAccountAlert(
  root,
  { type, vm_id = null, code = '' },
  { now = Date.now(), cooldownMs = 300_000 } = {},
) {
  if (!root || !['login_required', 'no_available_accounts'].includes(type)) return null
  if (vm_id !== null && (typeof vm_id !== 'string' || !isValidVmId(vm_id))) return null
  try {
    const items = readAccountAlerts(root)
    const key = `${type}:${vm_id || 'pool'}`
    if (items.some((item) => item.key === key && now - Date.parse(item.created_at) < cooldownMs)) return null
    const alert = {
      id: randomUUID(),
      key,
      type,
      vm_id,
      code: unavailableCodes.has(code) ? code : '',
      message:
        type === 'login_required'
          ? '账号 OAuth 已失效，请重新授权；账号已停止调度。'
          : '请求暂无可用账号，请检查账号登录、调度、额度或并发状态。',
      created_at: new Date(now).toISOString(),
      acknowledged_at: null,
    }
    fs.mkdirSync(path.dirname(alertFile(root)), { recursive: true, mode: 0o700 })
    atomicWriteJson(alertFile(root), [...items.slice(-99), alert], { mode: 0o600 })
    console.info('[account-alert] ready', JSON.stringify({ alert_id: alert.id, type, vm_id }))
    return alert
  } catch (error) {
    console.warn('[account-alert] notification persistence failed', { code: error?.code || error?.name })
    return null
  }
}

export function acknowledgeAccountAlert(root, id) {
  if (typeof id !== 'string') return false
  const items = readAccountAlerts(root)
  const item = items.find((entry) => entry.id === id)
  if (!item) return false
  item.acknowledged_at = new Date().toISOString()
  atomicWriteJson(alertFile(root), items, { mode: 0o600 })
  return true
}
