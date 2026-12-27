import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AccountQuota } from '../../src/lib/pool/account-quota.mjs'
import { parseResetMs } from '../../src/lib/pool/quota-window.mjs'

function futureReset(msFromNow) {
  return new Date(Date.now() + msFromNow).toISOString()
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kin-quota-'))
}

test('ensure seeds account and is idempotent', () => {
  const q = new AccountQuota({
    dataDir: tmpDir(),
    config: {},
    accounts: [{ account_id: 'a1', vm_id: 'vm-1', email: 'a@x' }],
  })
  const acc = q.ensure({ account_id: 'a1' })
  assert.equal(acc.vm_id, 'vm-1')
  assert.equal(acc.email, 'a@x')
  assert.equal(acc.requests, 0)
  assert.equal(acc.unified['5h'].status, 'active')
})

test('test-chat last_probe does not overwrite a successful usage probe', () => {
  const q = new AccountQuota({ dataDir: tmpDir(), config: {} })
  q.recordLastProbe('a-keep', { ok: true, source: 'vm-oauth-usage' })
  q.recordLastProbe('a-keep', {
    ok: false,
    source: 'test-chat',
    error: 'OAuth access token has been revoked.',
  })
  const acc = q.repo.get('a-keep')
  assert.equal(acc.unified.last_probe.source, 'vm-oauth-usage')
  assert.equal(acc.unified.last_probe.ok, true)
})

test('tryAcquire enforces and releases the configured concurrency cap', () => {
  const q = new AccountQuota({
    dataDir: tmpDir(),
    accounts: [{ account_id: 'acc-reserve', max_concurrency: 1, concurrency_override: 1 }],
  })
  assert.equal(q.tryAcquire('acc-reserve').ok, true)
  assert.equal(q.tryAcquire('acc-reserve').reason, 'concurrency_limit')
  q.release('acc-reserve')
  assert.equal(q.tryAcquire('acc-reserve').ok, true)
  q.release('acc-reserve')
})

test('max_concurrency 0 blocks instead of treating as unlimited', () => {
  const q = new AccountQuota({ dataDir: tmpDir(), config: { concurrency: { default_max_per_account: 20 } } })
  q.ensure({ account_id: 'zero', max_concurrency: 0 })
  q.setMaxConcurrency('zero', 0, { override: true })
  const gate = q.canAccept('zero')
  assert.equal(gate.ok, false)
  assert.equal(gate.reason, 'concurrency_limit')
  assert.equal(gate.detail.max, 0)
})

test('rebindToVm moves the UUID row onto the new slot', () => {
  const q = new AccountQuota({ dataDir: tmpDir(), config: {} })
  q.ensure({ account_id: '1c5a7a73', vm_id: 'vm-02', email: 'old@x' })
  q.rebindToVm('1c5a7a73', 'vm-04', { email: 'new@x' })
  const acc = q.snapshot().accounts.find((a) => a.account_id === '1c5a7a73')
  assert.equal(acc.vm_id, 'vm-04')
  assert.equal(acc.email, 'new@x')
})

test('concurrency inflight gate stays in memory', () => {
  const q = new AccountQuota({ dataDir: tmpDir(), config: { concurrency: { default_max_per_account: 1 } } })
  q.ensure({ account_id: 'a7' })
  q.setMaxConcurrency('a7', 1, { override: true })
  q.acquire('a7')
  const gate = q.canAccept('a7')
  assert.equal(gate.ok, false)
  assert.equal(gate.reason, 'concurrency_limit')
  q.release('a7')
  assert.equal(q.canAccept('a7').ok, true)
})

test('rpm window blocks then recovers', () => {
  const q = new AccountQuota({ dataDir: tmpDir(), config: {} })
  q.ensure({ account_id: 'rpm-acc', max_concurrency: 8 })
  q.setMaxRpm('rpm-acc', 2, { override: true })
  assert.equal(q.tryAcquire('rpm-acc').ok, true)
  q.release('rpm-acc')
  assert.equal(q.tryAcquire('rpm-acc').ok, true)
  q.release('rpm-acc')
  const gate = q.canAccept('rpm-acc')
  assert.equal(gate.ok, false)
  assert.equal(gate.reason, 'rpm_limit')
  assert.equal(gate.detail.max, 2)
  assert.ok(gate.detail.reset_at > Date.now())
})

test('max_rpm 0 is unlimited', () => {
  const q = new AccountQuota({ dataDir: tmpDir(), config: {} })
  q.ensure({ account_id: 'rpm-off', max_concurrency: 8, max_rpm: 0 })
  for (let i = 0; i < 5; i++) {
    assert.equal(q.tryAcquire('rpm-off').ok, true)
    q.release('rpm-off')
  }
  assert.equal(q.canAccept('rpm-off').ok, true)
})

test('persistEffectiveWindows clears elapsed unified 7d_oi', () => {
  const q = new AccountQuota({ dataDir: tmpDir(), config: {} })
  const now = Date.parse('2026-10-19T09:00:00Z')
  const acc = q.ensure({ account_id: 'acc-wipe-oi' })
  acc.unified['7d_oi'] = { utilization: 1, reset: '1792206000', status: 'rejected' }
  acc.unified.headers = { '5h': { utilization: 0.1, status: 'allowed', reset: '2099-01-01T00:00:00Z' } }
  q.repo.save(acc)
  q.persistEffectiveWindows('acc-wipe-oi', { now })
  const oi = q.repo.get('acc-wipe-oi').unified['7d_oi']
  assert.equal(oi.utilization, 0)
  assert.equal(oi.status, 'active')
  assert.equal(oi.stale_reason, 'reset_elapsed')
})

test('official 0.90 plus header 0.40 is schedulable', () => {
  const q = new AccountQuota({
    dataDir: tmpDir(),
    config: { quota: { safety_ratio: 0.85, weekly_safety_ratio: 0.8, block_on_5h: true, block_on_7d: true } },
  })
  const acc = q.ensure({ account_id: 'acc-mix-open' })
  acc.unified.official = {
    '5h': { utilization: 0.9, status: 'allowed', reset: futureReset(4 * 3600_000) },
    '7d': { utilization: 0.9, status: 'allowed' },
  }
  acc.unified['5h'] = acc.unified.official['5h']
  acc.unified['7d'] = acc.unified.official['7d']
  acc.unified.headers = {
    sampled_at: new Date().toISOString(),
    '5h': { utilization: 0.4, status: 'allowed', reset: futureReset(4 * 3600_000) },
    '7d': { utilization: 0.2, status: 'allowed' },
  }
  q.repo.save(acc)
  assert.equal(q.canAccept('acc-mix-open').ok, true)
})

test('header 0.90 plus official 0.40 hits the 5h gate', () => {
  const q = new AccountQuota({
    dataDir: tmpDir(),
    config: { quota: { safety_ratio: 0.85, weekly_safety_ratio: 0.8, block_on_5h: true, block_on_7d: true } },
  })
  const acc = q.ensure({ account_id: 'acc-mix-shut' })
  acc.unified.official = {
    '5h': { utilization: 0.4, status: 'allowed', reset: futureReset(4 * 3600_000) },
  }
  acc.unified.headers = {
    sampled_at: new Date().toISOString(),
    '5h': { utilization: 0.9, status: 'allowed', reset: futureReset(4 * 3600_000) },
  }
  q.repo.save(acc)
  const gate = q.canAccept('acc-mix-shut')
  assert.equal(gate.ok, false)
  assert.equal(gate.reason, 'quota_5h_safety')
})
