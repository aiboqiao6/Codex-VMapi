import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { queryOpenaiQuota, resetOpenaiQuota } from '../../src/lib/oauth/openai-quota.mjs'

function fixture(t) {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'native-quota-'))
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }))
  fs.mkdirSync(path.join(projectRoot, 'vms'))
  fs.writeFileSync(
    path.join(projectRoot, 'vms', 'vm-native.json'),
    JSON.stringify({ id: 'vm-native', family: 'codex', platform: 'openai', codex_backend: 'official_native' }),
  )
  return {
    projectRoot,
    vmId: 'vm-native',
    fetchImpl: () => {
      throw new Error('Node must not contact OpenAI')
    },
  }
}
const quota = {
  rate_limits: [
    {
      primary: { used_percent: 41, window_minutes: 300, resets_at: 1900000000 },
      secondary: { used_percent: 20, window_minutes: 10080, resets_at: 1900100000 },
    },
  ],
  reset_credits: {
    available_count: 1,
    credits: [
      { id: 'credit1', status: 'available', reset_type: 'codex_rate_limits', expires_at: '2030-01-01T00:00:00Z' },
    ],
  },
}
function publishQuota(options) {
  const run = path.join(options.projectRoot, 'vms', options.vmId, 'run')
  fs.mkdirSync(run, { recursive: true })
  fs.writeFileSync(path.join(run, 'codex-client-quota.json'), JSON.stringify({ ...quota, observed_at: Date.now() }))
}

test('quota refresh reads the notification file without an account RPC', async (t) => {
  const options = fixture(t)
  publishQuota(options)
  const result = await queryOpenaiQuota({
    ...options,
    nativeCall: async () => assert.fail('quota sync must not call Codex'),
  })
  assert.equal(result.ok, true)
  assert.equal(result.reset_credits.available_count, 1)
  assert.equal(result.quota.utilization_5h, 0.41)
})

test('missing local data triggers the official quota read', async (t) => {
  const result = await queryOpenaiQuota({ ...fixture(t), allowFetch: true, nativeCall: async ({ operation }) => {
    assert.equal(operation, 'quota_read')
    return { ...quota, observed_at: Date.now() }
  } })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'official_codex_client')
})

test('manual refresh shares only a pending read', async (t) => {
  const options = fixture(t)
  publishQuota(options)
  let calls = 0
  const refresh = () => queryOpenaiQuota({ ...options, force: true, nativeCall: async () => {
    if (++calls === 1) throw new Error('temporarily unavailable')
    return { ...quota, observed_at: Date.now() }
  } })
  assert.equal((await refresh()).ok, false)
  assert.deepEqual((await Promise.all([refresh(), refresh()])).map((result) => result.ok), [true, true])
  assert.equal((await refresh()).ok, true)
  assert.equal(calls, 3)
})

test('reset consumes exactly one credit and waits for a new passive sample', async (t) => {
  const options = fixture(t), calls = []
  publishQuota(options)
  const result = await resetOpenaiQuota({
    ...options,
    idempotencyKey: 'same-key',
    nativeCall: async (args) => {
      calls.push(args.operation)
      assert.equal(args.idempotency_key, 'same-key')
      return { code: 'reset', windows_reset: 1 }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, ['credits_consume'])
  assert.equal(result.warning, 'reset_credit_cache_refresh_failed')
})
test('no reset credit never reports success or reopens an account', async (t) => {
  const options = fixture(t)
  const result = await resetOpenaiQuota({
    ...options,
    nativeCall: async () => ({ code: 'no_credit', windows_reset: 0 }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'no_credit')
})

test('an uncertain reset retry reuses its persisted key instead of consuming another card', async (t) => {
  const options = fixture(t),
    keys = []
  let first = true
  const nativeCall = async (args) => {
    keys.push(args.idempotency_key)
    if (first) {
      first = false
      throw Object.assign(new Error('connection lost after submit'), { code: 'native_timeout' })
    }
    return { code: 'already_redeemed', windows_reset: 1 }
  }
  const uncertain = await resetOpenaiQuota({ ...options, nativeCall })
  assert.equal(uncertain.ok, false)
  const recovered = await resetOpenaiQuota({ ...options, nativeCall })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.code, 'already_redeemed')
  assert.equal(keys.length, 2)
  assert.equal(keys[0], keys[1])
})

test('a stale notification must not suppress an official quota read', async t => {
  const options = fixture(t)
  publishQuota(options)
  fs.writeFileSync(path.join(options.projectRoot, 'vms', options.vmId, 'run/codex-client-quota.json'),
    JSON.stringify({ ...quota, observed_at: Date.now() - 120000 }))
  const result = await queryOpenaiQuota({ ...options, allowFetch: true,
    nativeCall: async () => ({ ...quota, observed_at: Date.now() }) })
  assert.equal(result.source, 'official_codex_client')
})

test('a 5h reading cannot regress inside a window, but a new window can start at zero', async t => {
  const opts = fixture(t)
  const now = Date.now()
  const read = (percent, time, reset) => queryOpenaiQuota({ ...opts, allowFetch: true, force: true,
    nativeCall: async () => ({ observed_at: time, rate_limits: [{ limit_id: 'codex',
      primary: { used_percent: percent, window_minutes: 300, resets_at: reset } }] }) })
  assert.equal((await read(92, now - 300, now + 10000)).quota.utilization_5h, 0.92)
  assert.equal((await read(85, now - 200, now + 10000)).quota.utilization_5h, 0.92)
  assert.equal((await read(0, now - 100, now + 18000000)).quota.utilization_5h, 0)
})

test('a premium limit notification cannot replace account quota', async t => {
  const result = await queryOpenaiQuota({ ...fixture(t), allowFetch: true, force: true,
    nativeCall: async () => ({ observed_at: Date.now(), rate_limits: [{ ...quota.rate_limits[0], limit_id: 'premium' }] }) })
  assert.equal(result.ok, false)
})

test('a weekly-only notification cannot drop an existing 5h limit and triggers a full read', async t => {
  const opts = fixture(t)
  await queryOpenaiQuota({ ...opts, force: true, nativeCall: async () => ({ ...quota, observed_at: Date.now() - 100 }) })
  const dir = path.join(opts.projectRoot, 'vms', opts.vmId, 'run')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'codex-client-quota.json'), JSON.stringify({
    observed_at: Date.now(), rate_limits: [{ secondary: quota.rate_limits[0].secondary }],
  }))
  assert.equal((await queryOpenaiQuota({ ...opts, allowFetch: false })).ok, false)
  let reads = 0
  const read = await queryOpenaiQuota({ ...opts, allowFetch: true, nativeCall: async () => {
    reads++
    return { ...quota, observed_at: Date.now() }
  } })
  assert.equal(reads, 1)
  assert.equal(read.quota.utilization_5h, 0.41)
})
