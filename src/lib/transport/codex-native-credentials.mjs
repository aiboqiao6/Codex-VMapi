import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, isValidVmId } from '../vm/vm-file.mjs'
import { nativeAccountUid } from '../vm/codex-account-container.mjs'
import { codexKernelTracked } from './codex-kernel-supervisor.mjs'

/** Import is an explicit stopped-account operation; refresh writes belong to Codex alone. */
export function importNativeCodexCredential(projectRoot, vm, account, { stageForBrowser = false } = {}) {
  if (!isValidVmId(vm?.id)) throw new TypeError('invalid native VM id')
  if (!stageForBrowser && (vm.status === 'running' || codexKernelTracked(vm.id)))
    throw Object.assign(new Error('Native credential import requires a stopped account'), {
      code: 'native_import_requires_stop',
      status: 409,
    })
  if (
    !account ||
    typeof account.access_token !== 'string' ||
    typeof account.refresh_token !== 'string' ||
    typeof account.id_token !== 'string' ||
    !account.id_token
  )
    throw Object.assign(new Error('Native Codex requires a complete official auth.json with an ID token'), {
      code: 'native_full_auth_required',
      status: 400,
    })
  const home = path.join(projectRoot, 'vms', vm.id, 'codex-native-home')
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const filename = path.join(home, stageForBrowser ? 'auth.import.json' : 'auth.json')
  atomicWriteJson(
    filename,
    {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        access_token: account.access_token,
        refresh_token: account.refresh_token,
        id_token: account.id_token,
        account_id: account.chatgpt_account_id || null,
      },
      last_refresh: typeof account.last_refresh === 'string' && Number.isFinite(Date.parse(account.last_refresh))
        ? account.last_refresh : new Date().toISOString(),
    },
    { mode: 0o600 },
  )
  if (process.getuid?.() === 0) {
    const { uid, gid } = nativeAccountUid(vm)
    fs.chownSync(filename, uid, gid)
  }
  if (!stageForBrowser)
    fs.rmSync(path.join(projectRoot, 'vms', vm.id, 'run/codex-client-quota.json'), { force: true })
  return home
}
