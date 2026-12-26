import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prepareAccountDirectories } from '../../src/lib/vm/codex-account-container.mjs'
import { restoreNativeAccounts } from '../../src/lib/vm/native-account-restore.mjs'
const account = (id) => ({ id, status: 'running', codex_backend: 'official_native', native_handoff_required: false })

test('one failed exit lookup cannot abort gateway startup or prevent another account restoring', async () => {
  const accounts = [account('vm-01'), account('vm-02')],
    started = [],
    persisted = [],
    warnings = []
  const result = await restoreNativeAccounts('/isolated', {
    list: () => accounts,
    get: (_root, id) => accounts.find((vm) => vm.id === id),
    start: async (vm) => {
      started.push(vm.id)
      if (vm.id === 'vm-01') return { ok: false, code: 'native_exit_geo_unverified' }
      vm.runtime = { container: 'test' }
      return { ok: true }
    },
    persist: (_root, id) => persisted.push(id),
    warn: (_message, details) => warnings.push(details),
  })
  assert.deepEqual(started, ['vm-01', 'vm-02'])
  assert.deepEqual(persisted, ['vm-02'])
  assert.deepEqual(result.failed, [{ id: 'vm-01', code: 'native_exit_geo_unverified' }])
  assert.deepEqual(result.restored, ['vm-02'])
  assert.equal(accounts[0].status, 'running')
  assert.equal(warnings.length, 1)
})
test('exceptions from one account are contained without logging credentials', async () => {
  const vm = account('vm-01'),
    messages = []
  const result = await restoreNativeAccounts('/isolated', {
    list: () => [vm],
    get: () => vm,
    start: async () => {
      throw new Error('socks5://private:secret@proxy.invalid')
    },
    persist: () => assert.fail(),
    warn: (...args) => messages.push(args),
  })
  assert.equal(result.failed[0].code, 'native_account_restore_failed')
  assert.doesNotMatch(JSON.stringify(messages), /private|secret|socks5:/)
})
test('stopped, legacy, and pending handoff accounts are never started during recovery', async () => {
  const accounts = [
    { ...account('vm-01'), status: 'stopped' },
    { ...account('vm-02'), codex_backend: 'legacy' },
    { ...account('vm-03'), native_handoff_required: true },
  ]
  const result = await restoreNativeAccounts('/isolated', {
    list: () => accounts,
    get: (_root, id) => accounts.find((vm) => vm.id === id),
    start: () => assert.fail(),
    persist: () => assert.fail(),
    warn: () => assert.fail(),
  })
  assert.deepEqual(result, { restored: [], failed: [] })
})

test('the account mount can be prepared while other requests run', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-mount-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const vm = account('vm-01')
  const base = path.join(root, 'vms', vm.id)
  const outside = path.join(root, 'outside')
  fs.writeFileSync(outside, 'keep')
  fs.mkdirSync(path.join(base, 'cli-home'), { recursive: true })
  fs.symlinkSync(outside, path.join(base, 'cli-home/link'))
  const before = fs.statSync(outside)
  const ready = prepareAccountDirectories(root, vm)
  assert.equal(fs.existsSync(path.join(base, 'run/timezone')), false)
  await ready
  assert.equal(fs.readFileSync(path.join(base, 'run/timezone'), 'utf8'), 'UTC\n')
  assert.equal(fs.readlinkSync(path.join(base, 'cli-home/link')), outside)
  assert.equal(fs.statSync(outside).uid, before.uid)
})
