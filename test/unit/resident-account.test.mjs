import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { AccountTestQueue } from '../../src/lib/admin/account-test-control.mjs'
import { WINDOW_5H_MS } from '../../src/lib/pool/quota-window.mjs'
import {
  clearResidentProtection, markResidentAccountLogin, protectionTransition, recommendedConcurrency, residentCooldownActive,
  residentProtectionUntil,
  normalizeMessageSchedule, scheduledMinute,
} from '../../src/lib/pool/resident-account-policy.mjs'

test('login and relogin immediately start three hours of protection, including on weekly-only accounts', () => {
  const t = 1_900_000_000_000
  const vm = {}
  markResidentAccountLogin(vm, t)
  assert.equal(residentProtectionUntil(vm, t - 1), 0)
  assert.equal(residentProtectionUntil(vm, t), t + 3 * 3_600_000)
  assert.equal(residentCooldownActive(vm, t + 3 * 3_600_000), false)
  assert.equal(residentCooldownActive(vm, t + 3 * 3_600_000 - 1), true)
  markResidentAccountLogin(vm, t + 3_600_000)
  vm.client_account = { has_5h_limit: false }
  assert.equal(residentProtectionUntil(vm, t + 3_600_000), t + 3_600_000 + 3 * 3_600_000)
  const weekly = { primary: { window_minutes: 10080, used_percent: 100 }, has_5h_limit: false }
  vm.resident_protection = protectionTransition(vm.resident_protection, weekly, t + 3_600_001)
  assert.equal(residentProtectionUntil(vm, t + 3_600_001), t + 3_600_000 + 3 * 3_600_000)
  const degraded = { account_health: { status: 'degraded' } }
  markResidentAccountLogin(degraded, t)
  assert.equal(residentCooldownActive(degraded, t), true)
  delete degraded.account_health
  assert.equal(residentCooldownActive(degraded, t + 1), true)
})

test('a five-hour window at 70% cools for the next full window independently from login', () => {
  const t = 1_900_000_000_000
  const reset = t + 600_000
  const five = { window_minutes: 300, used_percent: 70, resets_at: reset }
  const weekly = { window_minutes: 10080, used_percent: 100, resets_at: reset }
  assert.equal(protectionTransition(null, { primary: weekly }, t + 1), null)
  assert.equal(protectionTransition(null, { primary: { ...five, used_percent: 69.99 } }, t + 1), null)
  const login = { login_at: t }
  assert.equal(protectionTransition(login, { primary: five, observed_at: t - 1 }, t + 1), login)

  const armed = protectionTransition(null, { primary: weekly, secondary: five }, t + 1)
  const vm = { resident_protection: armed }
  assert.equal(residentCooldownActive(vm, reset - 1), false)
  assert.equal(residentCooldownActive(vm, reset), true)
  assert.equal(residentCooldownActive(vm, reset + WINDOW_5H_MS - 1), true)
  assert.equal(residentCooldownActive(vm, reset + WINDOW_5H_MS), false)
  assert.equal(residentCooldownActive({ ...vm, client_account: { has_5h_limit: false } }, reset), false)
  assert.equal(residentCooldownActive({ ...vm, account_health: { status: 'degraded' } }, reset), false)
  const nextReset = reset + WINDOW_5H_MS
  const duringCooldown = reset + 2 * 3_600_000
  const refreshed = { ...five, used_percent: 1, resets_at: nextReset }
  assert.equal(protectionTransition(armed, { primary: refreshed }, duringCooldown), armed)
  const nextFive = { primary: { ...five, resets_at: nextReset } }
  vm.resident_protection = protectionTransition(armed, nextFive, duringCooldown)
  assert.equal(residentProtectionUntil(vm, duringCooldown), nextReset)
  assert.equal(residentProtectionUntil(vm, nextReset), nextReset + WINDOW_5H_MS)
})

test('capacity reserves one seat and never counts unknown or protected accounts', () => {
  assert.equal(recommendedConcurrency([3, 5, 2, 0]), 9)
  assert.equal(recommendedConcurrency([4]), 4)
  assert.equal(recommendedConcurrency([]), 0)
})

test('message schedules accept midnight crossings and reject invalid intervals', () => {
  const schedule = normalizeMessageSchedule({ enabled: true, timezone: 'Asia/Shanghai',
    model: 'gpt-example', effort: 'high', interval_minutes: 15, windows: [{ start: '23:00', end: '01:00' }] })
  assert.equal(schedule.prompt, 'hello')
  assert.equal(scheduledMinute(schedule, new Date('2026-12-02T16:15:00Z')), true)
  assert.equal(scheduledMinute(schedule, new Date('2026-12-02T17:00:00Z')), false)
  assert.throws(() => normalizeMessageSchedule({ ...schedule, interval_minutes: 0 }))
})

test('parallel tests can use different accounts while a scheduled message skips a reserved account', async () => {
  const queue = new AccountTestQueue()
  let finish
  const first = queue.run('vm-1', () => new Promise(resolve => { finish = resolve }), { parallel: true })
  await queue.run('vm-2', async () => {}, { parallel: true })
  assert.equal(await queue.tryRunIdle('vm-1', () => assert.fail('conflicting message ran')), false)
  finish()
  await first
})

test('public prices use labeled standard columns, with no account token or fast-mode override', async () => {
  const { parseOfficialStandardPrices, syncOfficialPrices } = await import('../../src/lib/admin/official-price-sync.mjs')
  const markdown = [
    '### Standard pricing data',
    '| Model | Short context input | Short context output | Short context cached input |',
    '| gpt-test | $2.00 | $12.00 | $0.30 |',
    '| gpt-test (long context) | $4.00 | $24.00 | $0.50 |',
    '### Fast pricing data',
    '| Model | Input | Output | Cached input |',
    '| gpt-test | $4.00 | $24.00 | $0.60 |',
  ].join('\n')
  assert.deepEqual(parseOfficialStandardPrices(markdown)['gpt-test'].price, { input: 2, output: 12, cache_read: 0.3 })
  const calls = []
  await syncOfficialPrices({
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).hostname, 'developers.openai.com')
      assert.equal(init.headers.authorization, undefined)
      return new Response(markdown, { headers: { etag: 'new' } })
    },
    repo: { get: () => ({ etag: 'old' }), set: (...args) => calls.push(args) },
  })
  assert.equal(calls[0][1].etag, 'new')
})

test('legacy broad guards and cleared protection do not reapply at reset', () => {
  const reset = 1_900_000_000_000
  const legacy = { windows: { primary: reset }, until: reset + 3_600_000, reason: 'window_reset' }
  assert.equal(residentCooldownActive({ resident_protection: legacy }, reset + 1), false)
  const armed = { login_at: reset - WINDOW_5H_MS, reached_5h_reset_at: reset }
  const vm = { resident_protection: clearResidentProtection(armed, reset - 1) }
  assert.equal(residentCooldownActive(vm, reset + 2), false)
})

test('overlapping login and quota protection keep the later deadline and recover together', () => {
  const t = 1_900_000_000_000
  const reset = t + 900_000
  const vm = { resident_protection: { login_at: t, reached_5h_reset_at: reset } }
  assert.equal(residentProtectionUntil(vm, reset - 1), t + 3 * 3_600_000)
  assert.equal(residentProtectionUntil(vm, reset), reset + WINDOW_5H_MS)
  const weekly = { has_5h_limit: false, primary: { window_minutes: 10080, used_percent: 100 } }
  const weeklyProtection = protectionTransition(vm.resident_protection, weekly, reset)
  assert.equal(weeklyProtection.reached_5h_reset_at, undefined)
  assert.equal(residentProtectionUntil({ resident_protection: weeklyProtection }, reset), t + 3 * 3_600_000)
  vm.resident_protection = clearResidentProtection(vm.resident_protection, reset + 1)
  assert.equal(residentCooldownActive(vm, reset + 1), true)
})

test('capacity distinguishes a usable account without ledger history from an empty pool', async () => {
  const { estimateResidentCapacity } = await import('../../src/lib/pool/resident-account-policy.mjs')
  const vm = { id: 'a', max_concurrency: 4 }
  const options = { now: 1_900_000_000_000, policy: { limit_5h: 0.9, limit_7d: 0.9 } }
  assert.equal(estimateResidentCapacity([], options).recommended, 0)
  const result = estimateResidentCapacity([vm], options)
  assert.equal(result.recommended, 1)
  assert.equal(result.available_usd, null)
  assert.equal(result.estimate_status, 'insufficient_data')
})

test('budget limits measured concurrency by model spend per busy hour and reserves one seat', async () => {
  const { estimateResidentCapacity } = await import('../../src/lib/pool/resident-account-policy.mjs')
  const now = 1_900_000_000_000
  const vms = ['a', 'b'].map((id) => ({
    id, max_concurrency: 6, utilization_5h: 0.5, reset_5h: now + 1_800_000,
  }))
  const usage = vms.map(({ id }) => ({ vm_id: id, window_5h_cost: 20 }))
  const options = { now, policy: { limit_5h: 0.75 }, usage }
  const affordable = estimateResidentCapacity(vms, { ...options, usdPerBusyHour: 2 })
  assert.equal(affordable.available_usd, 20)
  assert.equal(affordable.recommended, 5)
  assert.equal(affordable.estimate_status, 'estimated')
  assert.equal(estimateResidentCapacity(vms, { ...options, usdPerBusyHour: 10 }).recommended, 1)
})

test('permanent manual cooling survives expiry while existing deadlines still expire', async () => {
  const { residentCooldownActive } = await import('../../src/lib/pool/resident-account-policy.mjs')
  assert.equal(residentCooldownActive({ manual_cooldown: { reason: 'manual', until: null } }), true)
  assert.equal(residentCooldownActive({ manual_cooldown: { reason: 'manual', until: 1 } }), false)
})

test('same-plan accounts share independent 5h and 7d budgets from unavailable peers', async () => {
  const { estimateResidentCapacity } = await import('../../src/lib/pool/resident-account-policy.mjs')
  const now = 1_900_000_000_000
  const hour = 3_600_000
  const vm = {
    id: 'active', plan_type: 'Plus', max_concurrency: 4,
    utilization_5h: 0.5, reset_5h: now + hour,
    utilization_7d: 0.25, reset_7d: now + hour * 48,
  }
  const calibrationAccounts = [
    { ...vm, id: 'five', plan_type: 'plus', utilization_7d: null },
    { ...vm, id: 'week', plan_type: 'PLUS', utilization_5h: null },
    { ...vm, id: 'business', plan_type: 'business' },
  ]
  const usage = [
    { vm_id: 'five', window_5h_cost: 10 },
    { vm_id: 'week', window_7d_cost: 20 },
    { vm_id: 'business', window_5h_cost: 0.1, window_7d_cost: 0.1 },
  ]
  const options = { now, usage, calibrationAccounts, usdPerBusyHour: 0.1 }
  const result = estimateResidentCapacity([vm], options)
  assert.equal(result.eligible_accounts, 1)
  assert.equal(result.recommended, 4)
  assert.ok(Math.abs(result.available_usd - 9) < 1e-8)
  assert.equal(result.estimate_status, 'estimated')
  const low = estimateResidentCapacity([vm], { ...options, usdPerBusyHour: 20, minutesPerRequest: 2 })
  assert.equal(low.recommended, 0)
  assert.equal(low.trial_concurrency, 1)
})

test('degraded accounts default to scheduled messages and preserve explicit settings', async () => {
  const { residentMessageSchedule } = await import('../../src/lib/pool/resident-account-policy.mjs')
  const { isCodexSlotReady } = await import('../../src/lib/pool/codex-slot-pool.mjs')
  const vm = {
    id: 'vm-degraded', platform: 'openai', family: 'codex', status: 'running', has_token: true,
    timezone: 'America/Los_Angeles', account_health: { status: 'degraded' },
  }
  const now = Date.now()
  assert.equal(residentMessageSchedule({ ...vm, account_health: null }), null)
  const schedule = residentMessageSchedule(vm, 'test')
  assert.equal(schedule.enabled, true)
  assert.equal(schedule.timezone, 'Asia/Shanghai')
  assert.equal(schedule.interval_minutes, 30)
  assert.deepEqual(schedule.windows, [{ start: '14:00', end: '18:00' }])
  for (const clock of ['06:00', '06:30', '09:30'])
    assert.equal(scheduledMinute(schedule, new Date(`2026-12-04T${clock}:00Z`)), true, clock)
  for (const clock of ['05:59', '06:15', '09:59', '10:00'])
    assert.equal(scheduledMinute(schedule, new Date(`2026-12-04T${clock}:00Z`)), false, clock)
  const configured = { ...vm, message_schedule: { ...schedule, model: 'saved-model' } }
  assert.equal(residentMessageSchedule(configured).model, 'saved-model')
  for (const status of ['healthy', 'testing', 'review_required', 'login_required'])
    assert.equal(residentMessageSchedule({ ...configured, account_health: { status } }), null, status)
  assert.equal(residentMessageSchedule({ ...vm, message_schedule: { enabled: false } }, 'test').enabled, false)
  assert.equal(isCodexSlotReady(vm, now), false)
  assert.equal(isCodexSlotReady(vm, now, { scheduledMessage: true }), true)
  assert.equal(isCodexSlotReady({ ...vm, account_health: { status: 'login_required' } }, now, { scheduledMessage: true }), false)
  assert.equal(isCodexSlotReady({ ...vm, manual_cooldown: { reason: 'manual', until: null } }, now, { scheduledMessage: true }), false)
})

test('capacity monitor reads visible calibration peers while only counting runnable seats', async () => {
  const { ResidentAccountMonitor } = await import('../../src/lib/admin/resident-account-monitor.mjs')
  const now = Date.now()
  const accounts = [{
    id: 'eligible', status: 'running', family: 'codex', codex_backend: 'official_native', has_token: true,
    plan_type: 'plus', utilization_5h: 0, reset_5h: now + 2 * 3600_000, max_concurrency: 4,
  }, {
    id: 'donor', status: 'stopped', family: 'codex', codex_backend: 'official_native', has_token: true,
    plan_type: 'Plus', utilization_5h: 0.5, reset_5h: now + 3600_000,
  }]
  const monitor = new ResidentAccountMonitor({
    root: new URL('../fixtures', import.meta.url).pathname,
    routing: () => ({}),
    requestLog: {
      residentCapacityUsage(visible, { model }) {
        assert.deepEqual(visible, accounts)
        assert.equal(model, 'test')
        return [{ vm_id: 'donor', window_5h_cost: 10, model_cost: 0.01, model_ms: 3_600_000, model_requests: 100 }]
      },
    },
  })
  const result = monitor.capacity(accounts, true, 'test')
  assert.equal(result.eligible_accounts, 1)
  assert.equal(result.estimated_accounts, 1)
  assert.ok(Math.abs(result.available_usd - 19) < 1e-8)
  assert.equal(result.recommended, 4)
})

test('pricing sync retries a transient timeout and saves the later response', async () => {
  const { syncOfficialPrices } = await import('../../src/lib/admin/official-price-sync.mjs')
  let calls = 0
  const saved = []
  await syncOfficialPrices({
    repo: { get: () => null, set: (_key, value) => saved.push(value) },
    fetchImpl: async () => {
      if (++calls === 1) throw new DOMException('timed out', 'TimeoutError')
      return new Response('Standard\n| Model | input | output | cached input |\n| gpt-test | $1 | $2 | $0.5 |')
    },
  })
  assert.equal(calls, 2)
  assert.equal(saved[0].openai['gpt-test'].price.input, 1)
})

test('the watchdog inspects all candidates together and reads results even when a container is missing', async (t) => {
  const { ResidentAccountMonitor } = await import('../../src/lib/admin/resident-account-monitor.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-watchdog-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const namespace = 'resident-fixture'
  const ids = ['vm-gone', 'vm-running', 'vm-stopped']
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), JSON.stringify({
    schema: 1, controller: 'host', mode: 'active', account_runtime: 'docker',
    namespace, account_image: 'resident:test',
  }))
  for (const id of ids) {
    fs.writeFileSync(path.join(root, 'vms', id + '.json'), JSON.stringify({
      id, family: 'codex', codex_backend: 'official_native', status: 'running', native_handoff_required: false,
    }))
  }
  const calls = []
  const run = async (binary, args) => {
    calls.push(args)
    assert.equal(binary, 'docker')
    const rows = [
      ['/'+namespace+'-running', { Running: true }, {
        'vm2api.deployment': namespace, 'vm2api.account': 'vm-running', 'vm2api.native.role': 'codex-account-v1',
      }],
      ['/'+namespace+'-stopped', { Running: false, ExitCode: 17 }, {
        'vm2api.deployment': namespace, 'vm2api.account': 'vm-stopped', 'vm2api.native.role': 'codex-account-v1',
      }],
    ]
    throw Object.assign(new Error('partial inspection'), {
      code: 1,
      stderr: 'Error: No such object: resident-fixture-gone\n',
      stdout: rows.map((row) => JSON.stringify(row)).join('\n'),
    })
  }
  const restarted = []
  const monitor = new ResidentAccountMonitor({ root, routing: () => ({}) })
  t.mock.method(console, 'warn', () => {})
  await monitor.watchdog({
    platform: 'linux',
    run,
    start: async (vm) => { restarted.push(vm.id); return { ok: true } },
  })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(-3).sort(), ['gone', 'running', 'stopped'].map((suffix) => namespace + '-' + suffix))
  assert.deepEqual(restarted, ['vm-stopped'])
})

test('the watchdog staggers Docker recovery and checks a fresh state on the next pass', async (t) => {
  const { ResidentAccountMonitor } = await import('../../src/lib/admin/resident-account-monitor.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-watchdog-burst-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const namespace = 'resident-burst'
  const ids = ['vm-01', 'vm-02', 'vm-03', 'vm-04']
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), JSON.stringify({
    schema: 1, controller: 'host', mode: 'active', account_runtime: 'docker',
    namespace, account_image: 'resident:test',
  }))
  for (const id of ids) {
    fs.mkdirSync(path.join(root, 'vms', id, 'codex-native-home'), { recursive: true })
    fs.writeFileSync(path.join(root, 'vms', id, 'codex-native-home/auth.json'),
      JSON.stringify({ tokens: { access_token: 'fixture' } }))
    fs.writeFileSync(path.join(root, 'vms', id + '.json'), JSON.stringify({
      id, family: 'codex', codex_backend: 'official_native', status: 'running', native_handoff_required: false,
    }))
  }
  t.mock.method(console, 'warn', () => {})
  const monitor = new ResidentAccountMonitor({ root, routing: () => ({}) })
  const exitCodes = new Map(ids.map(id => [id, 17]))
  const started = []
  const gate = Promise.withResolvers()
  const options = {
    platform: 'linux',
    run: async (_binary, args) => ({ stdout: args.slice(5).map(name => {
      const id = 'vm-' + name.slice(namespace.length + 1)
      return JSON.stringify(['/' + name, { Running: false, ExitCode: exitCodes.get(id) }, {
        'vm2api.deployment': namespace, 'vm2api.account': id, 'vm2api.native.role': 'codex-account-v1',
      }])
    }).join('\n') }),
    start: async (vm) => {
      started.push(vm.id)
      await gate.promise
      return { ok: vm.id !== 'vm-01' }
    },
  }
  const firstPass = monitor.watchdog(options)
  try {
    await nextTurn()
    assert.deepEqual(started, ids.slice(0, 2))
  } finally {
    gate.resolve()
    await firstPass
  }
  exitCodes.set('vm-03', 0)
  await monitor.watchdog(options)
  assert.deepEqual(started, ['vm-01', 'vm-02', 'vm-04'])

  const quotaReads = []
  const quotaGate = Promise.withResolvers()
  const sync = monitor.sync({ queryQuota: async ({ vmId }) => {
    quotaReads.push(vmId)
    await quotaGate.promise
    return { ok: true }
  } })
  try {
    await nextTurn()
    assert.deepEqual(quotaReads, ids.slice(0, 2))
  } finally {
    quotaGate.resolve()
    await sync
  }
  assert.deepEqual(quotaReads, ids)
})

test('a failed scheduled recovery drops the stale response ID and starts a fresh session', async (t) => {
  const { ResidentAccountMonitor } = await import('../../src/lib/admin/resident-account-monitor.mjs')
  const { getVm } = await import('../../src/lib/vm/vm-registry.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-recovery-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const id = 'vm-recovery'
  const home = path.join(root, 'vms', id, 'codex-native-home')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture' } }))
  const history = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }]
  fs.writeFileSync(path.join(root, 'vms', id + '.json'), JSON.stringify({
    id, family: 'codex', codex_backend: 'official_native', status: 'running',
    account_health: { status: 'degraded' },
    message_schedule: {
      enabled: true, timezone: 'Asia/Shanghai', model: 'gpt-test', effort: 'medium', prompt: 'hello',
      interval_minutes: 30, windows: [{ start: '14:00', end: '18:00' }],
    },
    resident_message: { session_id: 'resident-test', response_id: 'stale', history },
  }))
  const requests = []
  const monitor = new ResidentAccountMonitor({
    root, routing: () => ({}), runTest: async (request) => {
      requests.push(request)
      return { ok: false, error: { code: request.previous_response_id ? 'codex_session_missing' : 'account_test_busy' } }
    },
  })
  await monitor.sendMessages(new Date('2026-12-08T06:00:00Z'))
  assert.deepEqual(requests.map((request) => request.previous_response_id), ['stale', null])
  assert.equal(getVm(root, id).resident_message.response_id, null)
  await monitor.sendMessages(new Date('2026-12-08T06:30:00Z'))
  assert.equal(requests.length, 3)
  assert.notEqual(requests[0].session_id, requests[1].session_id)
  assert.equal(requests[1].message_history, undefined)
  assert.deepEqual(requests[2].message_history, [])
})
