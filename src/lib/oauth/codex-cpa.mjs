import { readCodexAccounts, isCodexVm } from '../vm/codex-slot.mjs'
import { isValidVmId } from '../vm/vm-file.mjs'

/** Read-only CLIProxyAPI Codex credential export; never refresh or stop a client. */
export function exportCodexCpa(root, vm) {
  if (!isValidVmId(vm?.id) || !isCodexVm(vm))
    throw Object.assign(new Error('账号不存在或不支持 CPA 导出'), { status: 404, code: 'account_not_found' })
  const account = readCodexAccounts(root, vm.id)[0]
  if (
    !account ||
    !['access_token', 'refresh_token', 'id_token'].every(
      (key) => typeof account[key] === 'string' && account[key].trim(),
    )
  )
    throw Object.assign(new Error('账号缺少完整的 Codex 凭据'), { status: 409, code: 'codex_credentials_incomplete' })
  const expires = Number(account.expires_at)
  return {
    type: 'codex',
    id_token: account.id_token,
    access_token: account.access_token,
    refresh_token: account.refresh_token,
    account_id: account.chatgpt_account_id || '',
    email: account.email || '',
    expired:
      Number.isFinite(expires) && expires > 0 && expires < 8640000000000 ? new Date(expires * 1000).toISOString() : '',
    last_refresh: account.last_refresh || '',
    ...(account.chatgpt_plan_type ? { plan_type: account.chatgpt_plan_type } : {}),
  }
}
