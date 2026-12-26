import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountTestQueue } from '../../src/lib/admin/account-test-control.mjs'

test('standalone tests share one execution slot and failures release it', async () => {
  const queue = new AccountTestQueue()
  let finish
  const first = queue.run(
    'vm-a',
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  await Promise.resolve()
  let secondStarted = false
  const second = queue.run('vm-b', async () => {
    secondStarted = true
    throw new Error('test failed')
  })
  assert.equal(secondStarted, false)
  assert.deepEqual(queue.snapshot('vm-a'), { running: true, queued: 0 })
  assert.deepEqual(queue.snapshot('vm-b'), { running: false, queued: 1 })
  finish('done')
  assert.equal(await first, 'done')
  await assert.rejects(second, /test failed/)
  assert.equal(await queue.run('vm-c', async () => 'next'), 'next')
  assert.deepEqual(queue.snapshot('vm-b'), { running: false, queued: 0 })
})

test('cancelling a queued test never executes it or blocks the next test', async () => {
  const queue = new AccountTestQueue()
  let finish
  const first = queue.run(
    'vm-a',
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  await Promise.resolve()
  const ac = new AbortController()
  let called = false
  const second = queue.run(
    'vm-b',
    async () => {
      called = true
    },
    { signal: ac.signal },
  )
  ac.abort()
  await assert.rejects(second, { name: 'AbortError' })
  finish()
  await first
  await queue.run('vm-c', async () => {})
  assert.equal(called, false)
})

test('batch workers bypass a serial test on another account and skip a conflicting test', async () => {
  const queue = new AccountTestQueue()
  let stopSerial
  let originalSignal
  const original = queue.run('vm-a', (signal) => {
    originalSignal = signal
    return new Promise((resolve) => { stopSerial = resolve })
  })
  await Promise.resolve()
  assert.equal(await queue.run('vm-b', async () => 'started', { batch: true }), 'started')
  assert.equal(originalSignal.aborted, false)

  await assert.rejects(queue.run('vm-a', () => assert.fail('busy'), { batch: true }), { code: 'account_test_busy' })
  assert.equal(originalSignal.aborted, false)
  stopSerial()
  await original
  assert.equal(queue.snapshot('vm-a').running, false)
})

test('a diagnostic leaves an active scheduled message connected', async () => {
  const queue = new AccountTestQueue()
  const finish = Promise.withResolvers()
  const message = queue.tryRunIdle('vm-a', async (signal) => { await finish.promise; return signal.aborted })
  await assert.rejects(queue.run('vm-a', () => assert.fail('busy')), { code: 'account_test_busy' })
  finish.resolve()
  assert.equal(await message, false)
})

test('test concurrency indicators count only actual reservations and release exactly once', () => {
  const queue = new AccountTestQueue()
  const release = queue.reserve('vm-a')
  assert.equal(queue.inFlight('vm-a'), 1)
  release()
  release()
  assert.equal(queue.inFlight('vm-a'), 0)
})

test('GPT tests take the ordinary account lease and cannot exceed its concurrency cap', async () => {
  const { tryAcquireOpenAISlot, openAIRuntimeSignals, resetOpenAIAccountRuntime } = await import(
    '../../src/lib/pool/openai-account-runtime.mjs'
  )
  const { accountTests } = await import('../../src/lib/admin/account-test-control.mjs')
  resetOpenAIAccountRuntime()
  const lease = tryAcquireOpenAISlot('vm-test-lease', { concurrency: 1, test: true })
  assert.equal(openAIRuntimeSignals('vm-test-lease').inFlight, 1)
  assert.equal(accountTests.inFlight('vm-test-lease'), 1)
  assert.equal(tryAcquireOpenAISlot('vm-test-lease', { concurrency: 1 }), null)
  lease.release()
  assert.equal(openAIRuntimeSignals('vm-test-lease').inFlight, 0)
  assert.equal(accountTests.inFlight('vm-test-lease'), 0)
})

test('priority claims cannot displace existing account connections', async () => {
  const { tryAcquireOpenAISlot, openAIRuntimeSignals, openAIProxyInFlight, resetOpenAIAccountRuntime } = await import(
    '../../src/lib/pool/openai-account-runtime.mjs'
  )
  resetOpenAIAccountRuntime()
  const interrupted = []
  const acquire = (id, label, options = {}) => tryAcquireOpenAISlot(id, {
    concurrency: 2, proxyId: 'shared', onPreempt: () => interrupted.push(label), ...options,
  })
  const first = acquire('vm-a', 'first', { test: true })
  const second = acquire('vm-a', 'second')
  const other = acquire('vm-b', 'other account')
  assert.equal(acquire('vm-a', 'rpm blocked', { testPriority: 2, maxRpm: 2 }), null)
  assert.deepEqual(interrupted, [])
  assert.equal(acquire('vm-a', 'probe', { test: true, testPriority: 2 }), null)
  first.release()
  const priority = acquire('vm-a', 'test', { test: true, testPriority: 2 })
  assert.ok(priority)
  assert.deepEqual(interrupted, [])
  first.release()
  assert.equal(openAIRuntimeSignals('vm-a').inFlight, 2)
  assert.equal(openAIProxyInFlight('shared'), 3)
  assert.equal(acquire('vm-a', 'protected', { testPriority: 2, concurrency: 1 }), null)
  assert.deepEqual(interrupted, [])
  for (const lease of [second, other, priority]) lease.release()
  assert.equal(openAIProxyInFlight('shared'), 0)
})
