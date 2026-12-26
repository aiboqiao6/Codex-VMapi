import fs from 'node:fs'
import path from 'node:path'

/** A durable maintenance gate. Only an explicit test-account exception allows upstream work. */
export function accountNetworkAllowed(root, vmId) {
  if (!root) return false
  try {
    const hold = JSON.parse(fs.readFileSync(path.join(root, '.runtime/account-network-hold.json'), 'utf8'))
    if (!hold || typeof hold !== 'object' || Array.isArray(hold)) return false
    if (hold.active === false) return true
    return Array.isArray(hold.test_accounts) && hold.test_accounts.includes(vmId)
  } catch (error) {
    return error.code === 'ENOENT'
  }
}

export function assertAccountNetworkAllowed(root, vmId) {
  if (!accountNetworkAllowed(root, vmId))
    throw Object.assign(new Error('账号网络已暂停，维护完成前不向上游发送请求'), {
      code: 'account_network_hold', status: 503,
    })
}
