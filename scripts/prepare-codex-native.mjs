import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { getVm, patchVmRecord } from '../src/lib/vm/vm-registry.mjs'
import { readCodexAccounts } from '../src/lib/vm/codex-slot.mjs'
import { codexKernelTracked } from '../src/lib/transport/codex-kernel-supervisor.mjs'
import { codexKernelHealth } from '../src/lib/transport/codex-kernel-client.mjs'
import { importNativeCodexCredential } from '../src/lib/transport/codex-native-credentials.mjs'
import { isValidVmId } from '../src/lib/vm/vm-file.mjs'

const { values } = parseArgs({
  options: { project: { type: 'string' }, vm: { type: 'string' }, apply: { type: 'boolean', default: false } },
})
if (!values.project || !isValidVmId(values.vm))
  throw new Error('usage: node scripts/prepare-codex-native.mjs --project ABSOLUTE_PROJECT --vm ACCOUNT_ID [--apply]')
const root = path.resolve(values.project)
const vm = getVm(root, values.vm)
if (!vm || vm.family !== 'codex') throw new Error('GPT account not found')
if (vm.node_id)
  throw new Error('This native candidate supports local accounts only; remote-node migration is not implemented')
if (vm.status !== 'stopped' || codexKernelTracked(vm.id))
  throw new Error('Stop this account in a separate maintenance window first')
const live = await codexKernelHealth(
  { projectRoot: root, vmId: vm.id, vm, homeDir: path.join(root, 'vms', vm.id, 'cli-home') },
  { timeoutMs: 1000 },
).catch(() => null)
if (live?.ok || Number(live?.status) === 200) throw new Error('An account kernel is still alive; migration refused')
const binary = process.env.KIN_CODEX_OFFICIAL_BIN || '/opt/official-codex/bin/codex'
fs.accessSync(binary, fs.constants.X_OK)
if (vm.codex_backend === 'official_native')
  throw new Error('Account already uses official native Codex; no credential snapshot was copied')
const account = readCodexAccounts(root, vm.id)[0]
if (!account?.id_token || !account.refresh_token)
  throw new Error('Import a complete official auth.json before migration')
if (values.apply) {
  importNativeCodexCredential(root, vm, account)
  patchVmRecord(root, vm.id, {
    codex_backend: 'official_native',
    schedulable: false,
    schedule_manual: true,
    schedule_disabled_reason: 'native_migration',
  })
}
console.log(
  JSON.stringify({
    vm_id: vm.id,
    backend: 'official_native',
    prepared: values.apply,
    dry_run: !values.apply,
    started: false,
    note: 'Credentials refresh and account operations now belong to the Codex client only when this stopped account is explicitly started.',
  }),
)
