import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeOpenAIQuotaPolicy, evaluateOpenAIQuotaGate } from '../../src/lib/pool/openai-quota-policy.mjs'
import { isCodexSlotReady, orderCodexSessionSlots } from '../../src/lib/pool/codex-slot-pool.mjs'

test('the five-hour business limit cannot exceed 95 percent', () => {
  assert.equal(normalizeOpenAIQuotaPolicy().limit_5h, 0.95)
  assert.equal(normalizeOpenAIQuotaPolicy({ limit_5h: 1 }).limit_5h, 0.95)
  const vm = { utilization_5h: 0.95, reset_5h: new Date(Date.now() + 60_000).toISOString() }
  assert.equal(evaluateOpenAIQuotaGate(vm, { limit_5h: 1 }).limited, true)
  assert.equal(evaluateOpenAIQuotaGate({ ...vm, utilization_5h: 0.949 }, {}).limited, false)
})

test('quality quarantine excludes business scheduling without altering credentials or operator flags', () => {
  const vm = {
    family: 'codex',
    platform: 'openai',
    has_token: true,
    schedulable: true,
    status: 'running',
    account_health: { status: 'degraded' },
  }
  assert.equal(isCodexSlotReady(vm), false)
  assert.equal(isCodexSlotReady({ ...vm, account_health: { status: 'healthy' } }), true)
})

test('95% blocks business including a direct pin, and a pinned Pelican test', () => {
  const now = 1_900_000_000_000
  const vm = {
    id: 'vm-cap', family: 'codex', status: 'running', has_token: true,
    codex: { extra: {
      codex_5h_used_percent: 72,
      codex_primary_window_minutes: 300,
      codex_primary_used_percent: 95,
      codex_primary_reset_at: new Date(now + 60_000).toISOString(),
    } },
  }
  assert.equal(orderCodexSessionSlots([vm], { now }).error, 'quota_exhausted')
  assert.equal(orderCodexSessionSlots([vm], { now, pin: vm.id }).error, 'quota_exhausted')
  assert.deepEqual(orderCodexSessionSlots([vm], { now, pin: vm.id, pelican: true }).ids, [])
  assert.deepEqual(orderCodexSessionSlots([vm], { now: now + 60_000, pin: vm.id }).ids, [vm.id])
})

test('ordinary pool traffic skips reset-protected accounts until the next five-hour boundary', () => {
  const reset = 1_900_000_000_000
  const nextReset = reset + 5 * 3_600_000
  const vm = { id: 'vm-protected', family: 'codex', status: 'running', has_token: true,
    resident_protection: { reached_5h_reset_at: reset } }
  assert.deepEqual(orderCodexSessionSlots([vm], { now: nextReset - 1 }).ids, [])
  assert.deepEqual(orderCodexSessionSlots([vm], { now: nextReset - 1, pin: vm.id, pelican: true }).ids, [])
  assert.deepEqual(orderCodexSessionSlots([vm], { now: nextReset }).ids, [vm.id])
})
