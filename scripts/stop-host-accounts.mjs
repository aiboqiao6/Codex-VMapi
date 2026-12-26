import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readHostDeployment } from '../src/lib/core/host-deployment.mjs'
import { listVmRecordFiles } from '../src/lib/vm/vm-file.mjs'
import { manageCodexAccountContainer } from '../src/lib/vm/codex-account-container.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const profile = readHostDeployment(root)
if (!profile) throw new Error('Host deployment configuration missing')
const requestFile = path.join(root, '.runtime/stop-accounts.request')
if (process.argv.includes('--if-requested') && !fs.existsSync(requestFile)) {
  console.log(JSON.stringify({ event: 'controller-restart', account_clients_preserved: true }))
  process.exit(0)
}
process.env.KIN_VM_PREFIX = profile.namespace
let failed = false
for (const file of listVmRecordFiles(path.join(root, 'vms'))) {
  const vm = JSON.parse(fs.readFileSync(path.join(root, 'vms', file), 'utf8'))
  if (vm.codex_backend !== 'official_native') continue
  const result = await manageCodexAccountContainer('stop', vm)
  if (!result.ok) failed = true
  console.log(JSON.stringify({ event: 'account-stop', vm_id: vm.id, ok: result.ok, action: result.action, code: result.code }))
}
if (failed) process.exitCode = 1
else if (fs.existsSync(requestFile)) fs.unlinkSync(requestFile)
