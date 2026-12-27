import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { clearAccountLoginGuard } from '../../src/lib/admin/account-health-monitor.mjs'
import { buildVmList } from '../../src/lib/admin/panel-api.mjs'
import { nativeQuotaFresh } from '../../src/lib/oauth/openai-quota.mjs'
import { codexAccountCandidate, orderCodexSessionSlots } from '../../src/lib/pool/codex-slot-pool.mjs'
import { evaluateOpenAIQuotaGate, mergeOpenAIQuotaPolicy } from '../../src/lib/pool/openai-quota-policy.mjs'
import { protectionTransition, residentProtectionUntil } from '../../src/lib/pool/resident-account-policy.mjs'
import { codexFailureHold } from '../../src/lib/protocol/handle-codex.mjs'
import { persistCodexQuotaSnapshot } from '../../src/lib/vm/codex-slot.mjs'
import { getVm, persistCodexUsage } from '../../src/lib/vm/vm-registry.mjs'

const now = 1_900_000_000_000
const reset = now + 60_000
const vm = { id: 'vm-protection', family: 'codex', status: 'running', has_token: true }
const policy = { reset_threshold_percent: 80, reset_protection_minutes: 45, login_protection_minutes: 10 }

function fixture(t, fields = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-protection-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms', vm.id), { recursive: true })
  fs.writeFileSync(path.join(root, 'vms', vm.id + '.json'), JSON.stringify({ ...vm, ...fields }))
  fs.writeFileSync(path.join(root, 'vms', vm.id, 'codex-credentials.json'), JSON.stringify({ accounts: [{ access_token: 'fixture' }] }))
  return root
}

test('protection accepts only supported settings with bounded values', () => {
  const defaults = mergeOpenAIQuotaPolicy({}, {})
  assert.equal(defaults.reset_threshold_percent, 70)
  assert.equal(defaults.reset_protection_minutes, 300)
  assert.equal(defaults.login_protection_minutes, 180)
  assert.equal(defaults.weekly_credits_enabled, true)
  for (const patch of [{ reset_protection_enabled: 1 }, { login_protection_enabled: 'false' },
    { reset_threshold_percent: 0 }, { reset_threshold_percent: 101 }, { reset_protection_minutes: -1 },
    { near_limit_points: NaN }, { quota_cache_seconds: 0 }, { rate_limit_seconds: null },
    { login_protection_minutes: 1.5 }, { weekly_credits_enabled: 'yes' }])
    assert.throws(() => mergeOpenAIQuotaPolicy({}, patch))
})

test('threshold and reset duration cover ordinary and pinned admission, independently of login', () => {
  const sample = { primary: { used_percent: 79, window_minutes: 300, resets_at: reset } }
  assert.equal(protectionTransition(null, sample, now, policy), null)
  sample.primary.used_percent = 80
  assert.equal(protectionTransition(null, sample, now, { reset_protection_enabled: false }), null)
  const account = { ...vm, resident_protection: protectionTransition(null, sample, now, policy) }
  for (const pin of [null, vm.id]) {
    const pick = (at, quotaPolicy) => orderCodexSessionSlots([account], { now: at, pin, quotaPolicy }).ids
    assert.deepEqual(pick(reset, policy), [])
    assert.deepEqual(pick(reset + 45 * 60_000, policy), [vm.id])
    assert.deepEqual(pick(reset, { reset_protection_enabled: false }), [vm.id])
  }
  const login = { resident_protection: { login_at: now } }
  assert.equal(residentProtectionUntil(login, now, policy), now + 600_000)
  assert.equal(residentProtectionUntil(login, now, { login_protection_enabled: false }), 0)
})

test('header and native snapshots use the same configured threshold', t => {
  const root = fixture(t)
  persistCodexUsage(root, vm.id, { now, policy, headers: {
    'x-codex-primary-used-percent': '75', 'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-after-seconds': '60',
  } })
  assert.ok(!getVm(root, vm.id).resident_protection?.reached_5h_reset_at)
  const sample = { observed_at: now, secondary: { window_minutes: 300, resets_at: reset, used_percent: 75 } }
  persistCodexQuotaSnapshot(root, vm.id, { sample, policy })
  assert.ok(!getVm(root, vm.id).resident_protection?.reached_5h_reset_at)
  sample.secondary.used_percent = 80
  persistCodexQuotaSnapshot(root, vm.id, { sample, policy })
  assert.equal(getVm(root, vm.id).resident_protection.reached_5h_reset_at, reset)
})

test('panel cooldown deadline and reauthorization review use saved policy', async t => {
  const login = Date.now() - 1000
  const root = fixture(t, { resident_protection: { login_at: login } })
  const result = await buildVmList({ cfg: { paths: { project: root } }, routingConfig: { codex: { quota: policy } } })
  const item = result.data.items[0]
  assert.equal(item.availability.until, login + 600_000)
  assert.equal(item.openai_quota_policy.login_protection_minutes, 10)
  const other = fixture(t, { account_health: { status: 'login_required' } })
  fs.mkdirSync(path.join(other, 'src/config'), { recursive: true })
  fs.writeFileSync(path.join(other, 'src/config/routing.json'), JSON.stringify({ codex: { quota: policy } }))
  clearAccountLoginGuard(other, vm.id)
  const health = getVm(other, vm.id).account_health
  assert.equal(Date.parse(health.next_test_at) - Date.parse(health.updated_at), 600_000)
})

test('refresh margin, cache lifetime, credit waiver and 429 wait are policy-driven', () => {
  const account = { ...vm, utilization_5h: 0.88, client_account: { quota_observed_at: now - 30_000 },
    codex: { extra: { codex_5h_used_percent: 88 } } }
  assert.equal(codexAccountCandidate(account, now, null, { near_limit_points: 8 }).concurrency, 1)
  assert.equal(codexAccountCandidate(account, now, null, { near_limit_points: 0 }).concurrency, 2)
  assert.equal(nativeQuotaFresh(account, now, { quota_cache_seconds: 30 }), false)
  assert.equal(nativeQuotaFresh(account, now, { quota_cache_seconds: 31 }), true)
  assert.equal(codexFailureHold({ status: 429 }, now, { rate_limit_seconds: 120 }).until, now + 120_000)
  const week = { utilization_7d: 1, codex_credits: { has_credits: true, unlimited: true, fetched_at: new Date(now).toISOString() } }
  assert.equal(evaluateOpenAIQuotaGate(week, {}, now).limited, false)
  assert.equal(evaluateOpenAIQuotaGate(week, { weekly_credits_enabled: false }, now).limited, true)
})

test('near-limit concurrency cannot exceed normal capacity', () => {
  const account = { ...vm, utilization_5h: 0.93 }
  const cap = (max_concurrency, near_limit_concurrency) =>
    codexAccountCandidate(account, now, null, { max_concurrency, near_limit_concurrency }).concurrency
  assert.equal(cap(4, 2), 2)
  assert.equal(cap(1, 3), 1)
  assert.throws(() => mergeOpenAIQuotaPolicy({}, { near_limit_concurrency: 0 }))
})

test('429 respects later Retry-After timestamps and minimum hold', () => {
  for (const value of ['180', new Date(now + 180_000).toUTCString(), '10', 'invalid']) {
    const hold = codexFailureHold({ status: 429, headers: { 'retry-after': value } }, now, { rate_limit_seconds: 90 })
    assert.equal(hold.until, now + (['10', 'invalid'].includes(value) ? 90_000 : 180_000))
  }
})
