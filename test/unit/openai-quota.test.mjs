import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  extraFromRateLimit,
  parseResetCreditDetails,
  mergeResetCredits,
  queryOpenaiQuota,
  persistNativeQuotaResult,
} from '../../src/lib/oauth/openai-quota.mjs'
import { persistCodexQuotaSnapshot } from '../../src/lib/vm/codex-slot.mjs'
import {
  evaluateOpenAIQuotaGate,
  effectiveOpenAIPolicy,
  mergeOpenAIQuotaPolicy,
} from '../../src/lib/pool/openai-quota-policy.mjs'

test('OpenAI local quota gate blocks equality without inventing a reset and recovers after reset', () => {
  const now = Date.parse('2026-10-06T00:00:00.000Z')
  const reset = new Date(now + 60_000).toISOString()
  const vm = {
    codex: {
      extra: {
        codex_5h_used_percent: 80,
        codex_5h_reset_at: reset,
        codex_7d_used_percent: 10,
        codex_7d_reset_at: reset,
      },
    },
  }
  assert.equal(evaluateOpenAIQuotaGate(vm, { limit_5h: 0.8, limit_7d: 1 }, now).reason, 'quota_5h_local')
  assert.equal(evaluateOpenAIQuotaGate(vm, { limit_5h: 0.81, limit_7d: 1 }, now).limited, false)
  const unknownReset = evaluateOpenAIQuotaGate(
    { codex: { extra: { codex_5h_used_percent: 80 } } },
    { limit_5h: 0.8 },
    now,
  )
  assert.equal(unknownReset.limited, true)
  assert.equal(unknownReset.until, null)
  assert.equal(
    evaluateOpenAIQuotaGate(
      { codex: { extra: { codex_5h_used_percent: 100, codex_5h_reset_at: new Date(now - 1).toISOString() } } },
      { limit_5h: 0.8 },
      now,
    ).limited,
    false,
  )
})

test('a complete weekly-only RPC drops stale five-hour limits but preserves the weekly gate', async (t) => {
  const { getVm, summarizeVm } = await import('../../src/lib/vm/vm-registry.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-weekly-quota-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeGptSlot(root)
  const id = 'vm-codex-01'
  const now = Date.now()
  const resets_at = Math.ceil(now / 1000) + 1800
  const sync = (observation, windows) => persistNativeQuotaResult(root, id, {
    observed_at: observation,
    rate_limits: [{ limit_id: 'codex', ...windows }],
  }, null, { fullRead: true })
  sync(now, {
    primary: { used_percent: 100, window_minutes: 300, resets_at },
    secondary: { used_percent: 10, window_minutes: 10080, resets_at },
  })
  assert.equal(evaluateOpenAIQuotaGate(getVm(root, id), {}, now).reason, 'quota_5h_local')
  sync(now + 1, { secondary: { used_percent: 100, window_minutes: 10080, resets_at } })
  const current = getVm(root, id)
  const vm = summarizeVm(current, root)
  assert.equal(vm.client_account.has_5h_limit, false)
  assert.equal(vm.utilization_5h, null)
  assert.equal(vm.utilization_7d, 1)
  assert.deepEqual(vm.codex_usage.windows.map(({ id }) => id), ['7d'])
  assert.equal(evaluateOpenAIQuotaGate(current, {}, now).reason, 'quota_7d_local')
})

test('OpenAI policy pins and null-reset inheritance remain platform-local', () => {
  const global = mergeOpenAIQuotaPolicy({}, { max_concurrency: 8, max_rpm: 120, max_sessions: 4 })
  assert.deepEqual(effectiveOpenAIPolicy({ policy: { maxConcurrency: 3, concurrencyOverride: true } }, global), {
    max_concurrency: 3,
    max_rpm: 120,
    max_sessions: 4,
    concurrency_override: true,
    rpm_override: false,
    sessions_override: false,
  })
  assert.equal(effectiveOpenAIPolicy({ policy: { maxSessions: 0, sessionsOverride: false } }, global).max_sessions, 4)
  assert.equal(effectiveOpenAIPolicy({ policy: { maxSessions: 6, sessionsOverride: true } }, global).max_sessions, 6)
})

test('extraFromRateLimit maps shorter window to 5h', () => {
  const extra = extraFromRateLimit({
    primary_window: {
      used_percent: 6,
      limit_window_seconds: 18000,
      reset_after_seconds: 100,
      reset_at: 1_800_000_000,
    },
    secondary_window: {
      used_percent: 34,
      limit_window_seconds: 604800,
      reset_after_seconds: 200,
      reset_at: 1_800_100_000,
    },
  })
  assert.equal(extra.codex_5h_used_percent, 6)
  assert.equal(extra.codex_7d_used_percent, 34)
  assert.equal(extra.codex_5h_window_minutes, 300)
  assert.equal(extra.codex_7d_window_minutes, 10080)
})

test('parseResetCreditDetails accepts array and object containers', () => {
  const listed = parseResetCreditDetails([
    { expiresAt: '2026-07-04T04:05:06Z', reset_type: 'codex_rate_limits', status: 'available' },
    { expires_at: '2026-07-05T00:00:00Z', resetType: 'other' },
  ])
  assert.equal(listed.available_count, 1)
  assert.equal(listed.credits[0].expires_at, '2026-07-04T04:05:06Z')

  const boxed = parseResetCreditDetails({
    available_count: 2,
    credits: [{ expires_at: '2026-07-04T04:05:06Z', reset_type: 'codex_rate_limits', status: 'available' }],
  })
  assert.equal(boxed.available_count, 2)
  assert.equal(boxed.credits.length, 1)
})

test('mergeResetCredits prefers detail count and expiration list', () => {
  const merged = mergeResetCredits(
    { available_count: 1, credits: [] },
    {
      available_count: 2,
      credits: [{ expires_at: '2026-07-04T04:05:06Z' }, { expires_at: '2026-07-05T00:00:00Z' }],
      list_present: true,
    },
  )
  assert.equal(merged.available_count, 2)
  assert.equal(merged.credits.length, 2)
})



function writeGptSlot(root, id = 'vm-codex-01') {
  const dir = path.join(root, 'vms', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(root, 'vms', `${id}.json`),
    JSON.stringify({
      id,
      platform: 'openai', codex_backend: 'official_native',
      family: 'codex',
      proxy: { url: 'socks5h://127.0.0.1:1080' },
      codex: { has_access: true, has_refresh: true, chatgpt_account_id: 'acc-1' },
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [{ id: 'codex', access_token: 'at', refresh_token: 'rt', chatgpt_account_id: 'acc-1' }],
    }),
  )
}




test('persistCodexQuotaSnapshot keeps expiration list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-snap-'))
  writeGptSlot(root)
  persistCodexQuotaSnapshot(root, 'vm-codex-01', {
    extra: { codex_5h_used_percent: 8, codex_7d_used_percent: 20 },
    resetCredits: { available_count: 1, credits: [{ expires_at: '2026-07-04T04:05:06Z' }] },
  })
  const vm = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-codex-01.json'), 'utf8'))
  assert.equal(vm.codex.extra.codex_5h_used_percent, 8)
  assert.equal(vm.codex.reset_credits.credits[0].expires_at, '2026-07-04T04:05:06Z')
})

test('persisted GPT quota survives summarizeVm and exposes plan_type', async () => {
  const { getVm, summarizeVm } = await import('../../src/lib/vm/vm-registry.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-openai-summary-'))
  writeGptSlot(root)
  const run = path.join(root, 'vms', 'vm-codex-01', 'run')
  fs.mkdirSync(run, { recursive: true })
  fs.writeFileSync(path.join(run, 'codex-client-quota.json'), JSON.stringify({
    observed_at: Date.now(),
    rate_limits: [{ plan_type: 'team',
      primary: { used_percent: 100, window_minutes: 300, resets_at: 1790449975 },
      secondary: { used_percent: 16, window_minutes: 10080, resets_at: 1791012272 } }],
    reset_credits: { available_count: 0, credits: [] },
  }))
  const result = await queryOpenaiQuota({ projectRoot: root, vmId: 'vm-codex-01' })
  assert.equal(result.ok, true)
  assert.equal(result.plan_type, 'team')
  const s = summarizeVm(getVm(root, 'vm-codex-01'), root)
  assert.equal(s.utilization_5h, 1)
  assert.equal(s.utilization_7d, 0.16)
  assert.equal(s.reset_5h, new Date(1_790_449_975_000).toISOString())
  assert.equal(s.reset_7d, new Date(1_791_012_272_000).toISOString())
  assert.equal(s.status_5h, 'limited')
  assert.deepEqual(
    s.codex_usage.windows.map((w) => [w.id, w.used_percent]),
    [
      ['5h', 100],
      ['7d', 16],
    ],
  )
  assert.equal(s.plan_type, 'team')
})

test('raw primary/secondary quota and normalized views agree at local boundaries', () => {
  const now = Date.parse('2026-10-07T00:00:00Z')
  const vm = {
    codex: {
      extra: {
        codex_primary_used_percent: 50,
        codex_primary_window_minutes: 300,
        codex_secondary_used_percent: 70,
        codex_secondary_window_minutes: 10080,
      },
    },
  }
  const gate = evaluateOpenAIQuotaGate(vm, { limit_5h: 0.5, limit_7d: 0.6 }, now)
  assert.equal(gate.reason, 'quota_5h_local')
  assert.equal(gate.until, null)
  vm.codex.extra.codex_primary_reset_at = new Date(now - 1).toISOString()
  assert.equal(evaluateOpenAIQuotaGate(vm, { limit_5h: 0.5, limit_7d: 0.6 }, now).reason, 'quota_7d_local')
  assert.equal(evaluateOpenAIQuotaGate({ utilization_5h: 1.2 }, { limit_5h: 1 }, now).reason, 'quota_5h_local')
  assert.equal(evaluateOpenAIQuotaGate({ utilization_5h: null }, { limit_5h: 0.3 }, now).limited, false)
})
