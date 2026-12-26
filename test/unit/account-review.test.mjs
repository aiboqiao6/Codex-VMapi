import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { saveAccountReview, readAccountReview, submitAccountReview } from '../../src/lib/admin/account-review.mjs'
import { patchVmRecord, getVm } from '../../src/lib/vm/vm-registry.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-review-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(
    path.join(root, 'vms', 'vm-test.json'),
    JSON.stringify({
      id: 'vm-test',
      schedulable: false,
      schedule_manual: true,
      account_health: { status: 'review_required', revision: 'rev1', review_id: 'result1' },
    }),
  )
  saveAccountReview(root, 'vm-test', { id: 'result1', text: '<svg></svg>', model: 'gpt-test' })
  return root
}

test('human healthy verdict clears only the automatic guard, with replay protection', (t) => {
  const root = fixture(t)
  assert.equal(readAccountReview(root, 'vm-test').text, '<svg></svg>')
  const state = submitAccountReview(root, 'vm-test', { review_id: 'result1', verdict: 'healthy' })
  assert.equal(state.status, 'healthy')
  assert.equal(state.review_method, 'manual')
  assert.equal(state.next_test_at, null)
  assert.equal(getVm(root, 'vm-test').schedulable, false)
  assert.equal(getVm(root, 'vm-test').schedule_manual, true)
  assert.throws(() => submitAccountReview(root, 'vm-test', { review_id: 'result1', verdict: 'healthy' }), {
    status: 409,
  })
})

test('human degraded verdict schedules the next drawing exactly 48 hours later', (t) => {
  const root = fixture(t)
  const now = 1_800_000_000_000
  const state = submitAccountReview(
    root,
    'vm-test',
    { review_id: 'result1', verdict: 'degraded', reason: '自行车结构错误' },
    { now },
  )
  assert.equal(Date.parse(state.next_test_at), now + 48 * 3600_000)
  assert.equal(state.reason, '自行车结构错误')
})

test('stale result, invalid verdict, and new logout guard cannot be bypassed', (t) => {
  const root = fixture(t)
  assert.throws(() => submitAccountReview(root, 'vm-test', { review_id: 'old', verdict: 'healthy' }), { status: 409 })
  assert.throws(() => submitAccountReview(root, 'vm-test', { review_id: 'result1', verdict: 'ok' }), { status: 400 })
  patchVmRecord(root, 'vm-test', { account_health: { status: 'login_required', revision: 'logout' } })
  assert.throws(() => submitAccountReview(root, 'vm-test', { review_id: 'result1', verdict: 'healthy' }), {
    status: 409,
  })
  assert.equal(getVm(root, 'vm-test').account_health.status, 'login_required')
})

test('result storage is private, bounded, and rejects unsafe account paths', (t) => {
  const root = fixture(t)
  assert.equal(fs.statSync(path.join(root, 'vms', 'vm-test', 'account-review.json')).mode & 0o777, 0o600)
  assert.throws(() => saveAccountReview(root, '../bad', { text: 'x' }), { status: 400 })
  assert.throws(() => saveAccountReview(root, 'vm-test', { text: ' ' }), { status: 400 })
  assert.throws(() => saveAccountReview(root, 'vm-test', { text: 'a'.repeat(2 * 1024 * 1024 + 1) }), { status: 400 })
})
