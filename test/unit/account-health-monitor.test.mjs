import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountHealthMonitor, observeAccountFailure } from '../../src/lib/admin/account-health-monitor.mjs'
import { accountHealthBlocked, clearEmergencyAccountGuard } from '../../src/lib/pool/account-health-policy.mjs'

test('Claude recovery uses its triggering model rather than the global GPT test model', async () => {
  const calls = []
  const {monitor, vms} = fixture(async (_id, options) => {
    calls.push(options.model)
    return {ok: true, model: options.model, text: '<svg />'}
  })
  const vm = vms.get('vm-a')
  vm.platform = 'anthropic'; vm.family = 'claude'; vm.claude_backend = 'original_cli'
  vm.account_health.model = 'claude-sonnet-4-6'
  monitor.config = () => ({model: 'gpt-5.4'})
  await monitor.run(vm.id)
  assert.deepEqual(calls, ['claude-sonnet-4-6'])
})

function fixture(runTest) {
  let now = 1_800_000_000_000
  const vms = new Map([
    [
      'vm-a',
      {
        id: 'vm-a',
        family: 'codex',
        platform: 'openai',
        has_token: true,
        schedulable: false,
        account_health: {
          status: 'testing',
          revision: 'initial',
          model: 'gpt-5.4',
          next_test_at: new Date(now).toISOString(),
        },
      },
    ],
    ['vm-b', { id: 'vm-b', family: 'codex', platform: 'openai', has_token: true }],
  ])
  const notices = []
  const reviews = []
  const monitor = new AccountHealthMonitor({
    config: () => ({ enabled: true }),
    readVm: (id) => vms.get(id),
    listVms: () => [...vms.values()],
    writeState: (id, state) => {
      vms.get(id).account_health = state
    },
    runTest,
    saveReview: (id, review) => reviews.push({ id, ...review }),
    notifyReview: (notice) => notices.push(notice),
    now: () => now,
  })
  return {
    monitor,
    vms,
    notices,
    reviews,
    advance: (ms) => {
      now += ms
    },
  }
}

test('successful drawing waits for manual review and never calls another account', async () => {
  const calls = []
  const { monitor, vms, notices, reviews, advance } = fixture(async (id) => {
    calls.push(id)
    return {
      ok: true,
      text: id === 'vm-a' ? '<html><svg></svg></html>' : '{"degraded":false,"confidence":0.99,"reason":"符合要求"}',
    }
  })
  await monitor.run('vm-a')
  assert.deepEqual(calls, ['vm-a'])
  assert.equal(vms.get('vm-a').account_health.status, 'review_required')
  assert.equal(vms.get('vm-a').account_health.next_test_at, null)
  assert.ok(vms.get('vm-a').account_health.review_id)
  assert.equal(reviews[0].text, '<html><svg></svg></html>')
  assert.equal(notices.length, 1)
  advance(49 * 3600_000)
  await monitor.tick()
  assert.equal(calls.length, 1)
  assert.equal(notices.length, 1)
  assert.equal(vms.get('vm-a').schedulable, false)
})

test('degraded accounts retest when due, then await the next human verdict', async () => {
  let count = 0
  const { monitor, vms, advance } = fixture(async (id) => {
    count++
    return {
      ok: true,
      text: id === 'vm-a' ? '<svg></svg>' : '{"degraded":true,"confidence":0.99,"reason":"任务未完成"}',
    }
  })
  vms.get('vm-a').account_health.status = 'degraded'
  vms.get('vm-a').account_health.next_test_at = new Date(1_800_000_000_000 + 48 * 3600_000).toISOString()
  advance(47 * 3600_000)
  await monitor.tick()
  assert.equal(count, 0)
  advance(3600_000)
  await monitor.tick()
  assert.equal(count, 1)
  assert.equal(vms.get('vm-a').account_health.status, 'review_required')
})

test('network failure retries later without producing a human review', async () => {
  const { monitor, vms } = fixture(async () => ({ ok: false, error: { message: 'ECONNRESET' } }))
  await monitor.run('vm-a')
  assert.equal(vms.get('vm-a').account_health.status, 'review_required')
  assert.match(vms.get('vm-a').account_health.reason, /ECONNRESET/)
})

test('a late successful review cannot erase a newer login failure', async () => {
  const { monitor, vms } = fixture(async (id) => {
    vms.get('vm-a').account_health = { status: 'login_required', revision: 'new-login-failure' }
    return { ok: true, text: id === 'vm-a' ? '<svg></svg>' : '{"degraded":false,"confidence":0.99,"reason":"正常"}' }
  })
  await monitor.run('vm-a')
  assert.equal(vms.get('vm-a').account_health.status, 'login_required')
})

test('a failed state write still excludes the account immediately in memory', (t) => {
  const id = 'vm-io-failure'
  t.after(() => clearEmergencyAccountGuard(id))
  assert.throws(
    () =>
      observeAccountFailure(
        '/test',
        id,
        { status: 401 },
        {
          readVm: () => ({ id }),
          notify: () => {},
          persistVm: () => {
            throw Object.assign(new Error('storage unavailable'), { code: 'EIO' })
          },
        },
      ),
    { code: 'EIO' },
  )
  assert.equal(accountHealthBlocked({ id }), true)
})

for (const previous of [null, { status: 'testing', revision: 'probe-in-progress' }]) {
  test('serverOverloaded during a test enters durable cooldown without recursively launching tests: ' + (previous?.status || 'healthy'), () => {
    const vm = { id: 'vm-test-overload', schedulable: true, account_health: previous }
    const options = { test: true, routing: { codex: { account_testing: { error_retry_minutes: 7 } } },
      readVm: () => vm, persistVm: (root, id, patch) => Object.assign(vm, patch), notify: () => {} }
    const before = Date.now()
    const result = { ok: false, status: 200, error: { code: 'codex_turn_failed', message: '官方客户端回合失败（serverOverloaded）' } }
    const state = observeAccountFailure('/test', vm.id, result, options)
    assert.equal(state?.status, 'review_required')
    assert.equal(state.trigger, 'test_failure')
    assert.ok(Date.parse(state.next_test_at) >= before + 7 * 60_000)
    assert.equal(accountHealthBlocked(vm), true)
    assert.equal(vm.schedulable, true)
    assert.equal(observeAccountFailure('/test', vm.id, result, options), null, 'duplicate stream/final errors retain the same cooldown')
    assert.equal(vm.account_health.revision, state.revision)
  })
}

test('manual review does not consume reviewer accounts, including capped ones', async () => {
  const calls = []
  const { monitor, vms } = fixture(async (id) => {
    calls.push(id)
    return {
      ok: true,
      text: id === 'vm-a' ? '<svg></svg>' : '{"degraded":false,"confidence":0.99,"reason":"符合要求"}',
    }
  })
  vms.get('vm-b').utilization_5h = 1
  vms.set('vm-c', { id: 'vm-c', family: 'codex', platform: 'openai', has_token: true, utilization_5h: 0.1 })
  await monitor.run('vm-a')
  assert.deepEqual(calls, ['vm-a'])
})

test('manual review does not require any other usable account', async () => {
  const calls = []
  const { monitor, vms } = fixture(async (id) => {
    calls.push(id)
    if (id === 'vm-b') return { ok: false, error: { message: 'ECONNRESET' } }
    return {
      ok: true,
      text: id === 'vm-a' ? '<svg></svg>' : '{"degraded":false,"confidence":0.99,"reason":"符合要求"}',
    }
  })
  vms.set('vm-c', { id: 'vm-c', family: 'codex', platform: 'openai', has_token: true })
  await monitor.run('vm-a')
  assert.deepEqual(calls, ['vm-a'])
  assert.equal(vms.get('vm-a').account_health.status, 'review_required')
})

test('pending review is announced after monitor restart even with automatic testing disabled', async () => {
  const { monitor, vms, notices } = fixture(async () => {
    throw new Error('must not run')
  })
  vms.get('vm-a').account_health = { status: 'review_required', review_id: 'durable-result', next_test_at: null }
  monitor.config = () => ({ enabled: false })
  await monitor.tick()
  await monitor.tick()
  assert.equal(notices.length, 1)
  assert.equal(notices[0].review_id, 'durable-result')
})

test('a storage failure retains quarantine and schedules a retry without a false ready notice', async () => {
  const { monitor, vms, notices } = fixture(async () => ({ ok: true, text: '<svg />' }))
  monitor.saveReview = () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  }
  await monitor.run('vm-a')
  assert.equal(vms.get('vm-a').account_health.status, 'review_required')
  assert.equal(vms.get('vm-a').account_health.review_id, null)
  assert.ok(vms.get('vm-a').account_health.next_test_at)
  assert.equal(notices.length, 0)
})
