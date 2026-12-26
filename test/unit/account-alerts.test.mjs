import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  recordAccountAlert,
  readAccountAlerts,
  acknowledgeAccountAlert,
  isNoAvailableAccountError,
} from '../../src/lib/admin/account-alerts.mjs'
import {
  observeAccountFailure,
  clearAccountLoginGuard,
  AccountHealthMonitor,
  requestAccountReview,
} from '../../src/lib/admin/account-health-monitor.mjs'
import { residentProtectionUntil } from '../../src/lib/pool/resident-account-policy.mjs'
import { pickCodexCandidates } from '../../src/lib/protocol/handle-codex.mjs'
import { getVm } from '../../src/lib/vm/vm-registry.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-alerts-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(
    path.join(root, 'vms', 'vm-test.json'),
    JSON.stringify({
      id: 'vm-test',
      platform: 'openai',
      family: 'codex',
      schedulable: false,
      account_testing_enabled: false,
    }),
  )
  return root
}

test('a real logout creates one notification; network and repeated auth failures do not spam', (t) => {
  const root = fixture(t)
  observeAccountFailure(root, 'vm-test', { status: 401, transportError: true })
  assert.equal(readAccountAlerts(root).length, 0)
  observeAccountFailure(root, 'vm-test', { status: 401 })
  assert.equal(readAccountAlerts(root)[0].type, 'login_required')
  const revision = getVm(root, 'vm-test').account_health.revision
  observeAccountFailure(root, 'vm-test', { status: 401 })
  assert.equal(readAccountAlerts(root).length, 1)
  assert.equal(getVm(root, 'vm-test').account_health.revision, revision)
})

test('reauthorization waits three hours before the mandatory Pelican review even with testing switched off', async (t) => {
  const root = fixture(t)
  const loggedInAt = 1_900_000_000_000
  let now = loggedInAt
  t.mock.method(Date, 'now', () => now)
  observeAccountFailure(root, 'vm-test', { status: 401 })
  clearAccountLoginGuard(root, 'vm-test')
  const state = getVm(root, 'vm-test').account_health
  assert.equal(state.status, 'testing')
  assert.equal(state.trigger, 'reauthorization')
  const due = loggedInAt + 3 * 3_600_000
  assert.equal(Date.parse(state.next_test_at), due)
  assert.equal(residentProtectionUntil(getVm(root, 'vm-test'), now), due)
  let calls = 0
  const monitor = new AccountHealthMonitor({
    projectRoot: root,
    config: () => ({ enabled: false }),
    now: () => now,
    notifyReview: () => {},
    runTest: async () => {
      calls++
      return { ok: true, text: '<svg />' }
    },
  })
  now = due - 1
  await monitor.run('vm-test')
  await monitor.tick()
  assert.equal(calls, 0)
  assert.equal(requestAccountReview(root, 'vm-test', { ok: true, text: '<svg />' }), null)
  assert.equal(getVm(root, 'vm-test').account_health.revision, state.revision)
  const req = { apiKeyKind: 'master', headers: { 'x-kin-vm': 'vm-test', 'x-kin-pelican': '1' } }
  assert.equal(pickCodexCandidates(root, req).error, 'reauthorization_cooldown')
  now = due
  assert.deepEqual(pickCodexCandidates(root, req).ids, ['vm-test'])
  await monitor.tick()
  assert.equal(calls, 1)
  assert.equal(getVm(root, 'vm-test').account_health.status, 'review_required')
  assert.equal(getVm(root, 'vm-test').schedulable, false)
  clearAccountLoginGuard(root, 'vm-test')
  assert.equal(getVm(root, 'vm-test').account_health.status, 'review_required')
})

test('pool alerts survive restart, throttle to five minutes, and support acknowledgment', (t) => {
  const root = fixture(t)
  const now = 1_800_000_000_000
  const first = recordAccountAlert(root, { type: 'no_available_accounts', code: 'no_codex_vm' }, { now })
  assert.ok(first)
  assert.equal(recordAccountAlert(root, { type: 'no_available_accounts' }, { now: now + 299999 }), null)
  assert.equal(acknowledgeAccountAlert(root, first.id), true)
  assert.ok(readAccountAlerts(root)[0].acknowledged_at)
  assert.ok(recordAccountAlert(root, { type: 'no_available_accounts' }, { now: now + 300000 }))
  assert.equal(readAccountAlerts(root).length, 2)
  assert.equal(isNoAvailableAccountError('no_codex_vm'), true)
  assert.equal(isNoAvailableAccountError('upstream_transport'), false)
  assert.equal(isNoAvailableAccountError('invalid_api_key'), false)
})
