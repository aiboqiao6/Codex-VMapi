import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ApiKeyStore } from '../../src/lib/admin/api-keys.mjs'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'

test('removed monetary quotas never block keys; RPM and concurrency remain enforced', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-key-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new ApiKeyStore({ dataDir: dir })
  const key = store.create({ name: 'tokens only', max_concurrency: 1, rpm: 5 })
  const rec = store.getById(key.id)
  store.repo.update({
    ...rec,
    quota: 1,
    quota_used: 999,
    rate_limit_5h: 1,
    usage_5h: 999,
    window_5h_start: new Date().toISOString(),
  })
  assert.equal(store.canAccept(store.getById(key.id)).ok, true)
  assert.equal(store.acquire(store.getById(key.id)).ok, true)
  assert.equal(store.acquire(store.getById(key.id)).code, 'api_key_concurrency_limit')
  store.release(key.id)
  store.recordUsage(
    key.id,
    { input_tokens: 100, output_tokens: 10, total_cost: 1000 },
    { model: 'gpt-5', officialCost: 500 },
  )
  const after = store.getById(key.id)
  assert.equal(after.requests, 1)
  assert.equal(after.tokens_in, 100)
  assert.equal(after.tokens_out, 10)
  assert.equal(after.quota_used, 999, 'removed billing columns must not accrue spend')
  assert.equal(after.status, 'active')
  store.repo.update({ ...after, status: 'quota_exhausted' })
  assert.equal(store.canAccept(store.getById(key.id)).ok, true, 'old monetary exhaustion must not block a key')
  store.repo.update({ ...after, status: 'disabled' })
  assert.equal(store.canAccept(store.getById(key.id)).code, 'api_key_disabled')
})

test('request logs calculate local estimates and ignore caller supplied prices', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-log-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new RequestLogStore({ dataDir: dir })
  const ctx = store.start(
    { method: 'POST', url: '/v1/responses', headers: {}, socket: {} },
    { protocol: 'openai.responses', pathName: '/v1/responses' },
  )
  store.finish(ctx, {
    status: 502,
    model: 'gpt-5',
    usage: { input_tokens: 100, output_tokens: 10 },
    total_cost: 900,
    actual_cost: 999,
    pricing_model: 'fake',
    error_message: 'provider failure',
  })
  const row = store._mem.at(-1)
  assert.equal(row.input_tokens, 100)
  assert.equal(row.error_message, 'provider failure')
  assert.ok(row.total_cost > 0 && row.total_cost < 1)
  assert.equal(row.actual_cost, undefined)
  assert.equal(row.pricing_model, 'gpt-5')
})
