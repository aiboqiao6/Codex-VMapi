import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { managementPayload } from '../../src/lib/core/gpt-edition.mjs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'

test('account outcomes count HTTP 200 stream errors and respect the seven-day window', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-counts-'))
  const db = createDatabase({ dbPath: path.join(dir, 'test.db') }), logs = new UsageLogsRepo(db)
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const now = Date.parse('2026-11-12T01:00:00Z')
  for (const [id, status, error_code, age] of [
    ['ok', 200, null, 1], ['overload', 200, 'codex_turn_failed', 1],
    ['fail', 502, 'upstream_error', 1], ['limit', 429, 'rate_limit_exceeded', 1],
    ['cancel', 200, 'client_cancelled', 1], ['old', 502, 'upstream_error', 8],
  ]) logs.insertSummary({ id, request_id: id, created_at: new Date(now - age * 86400000).toISOString(),
    vm_id: 'vm-test', account_id: 'account-test', status, error_code })
  const stats = logs.accountUsageStats({ now }), row = stats.accounts[0]
  assert.equal(row.window_7d_requests, 5)
  assert.equal(row.window_7d_success, 2)
  assert.equal(row.window_7d_errors, 3)
  assert.equal(stats.window_7d.success, 2)
  assert.equal(stats.window_7d.errors, 3)
})

test('account ledger retains stored amounts and computes new local estimates without charging keys', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-ledger-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const logs = new RequestLogStore({ dataDir })
  const ctx = logs.start({ method: 'POST', url: '/v1/responses', headers: {}, socket: {} },
    { protocol: 'openai.responses', pathName: '/v1/responses' })
  logs.finish(ctx, { status: 200, vm_id: 'vm-01', account_id: 'a', model: 'gpt-5',
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 500 }, total_cost: 999 })
  const row = logs._mem.at(-1)
  assert.ok(row.total_cost > 0 && row.total_cost < 1)
  assert.equal(row.actual_cost, undefined)
  const usage = logs.accountUsageStats()
  assert.equal(usage.accounts[0].window_5h_cost, row.total_cost)
  assert.equal(usage.accounts[0].window_7d_cost, row.total_cost)
  const result = managementPayload({ items: [{ total_cost: row.total_cost, window_5h_cost: row.total_cost,
    quota_usd: 8, balance: 9, total_tokens: 1600 }] })
  assert.equal(result.items[0].total_cost, row.total_cost)
  assert.equal(result.items[0].balance, undefined)
  logs.db.prepare('UPDATE usage_logs SET total_cost=NULL,pricing_model=NULL WHERE request_id=?').run(ctx.request_id)
  const reopened = new RequestLogStore({ dataDir, db: logs.db })
  assert.equal(reopened.accountUsageStats().accounts[0].total_cost, row.total_cost,
    'rows collected during the missing-ledger period are recovered from stored token usage')
  const separate = logs.start({ method: 'POST', url: '/v1/responses', headers: {}, socket: {} }, {})
  const counted = logs.finish(separate, { status: 200, model: 'gpt-5', input_tokens: 1000, output_tokens: 100 })
  assert.ok(counted.total_cost > 0, 'flat token counters are estimated even without a usage object')
})

test('cost ledger aligns each account to its own quota resets, including elapsed and missing resets', t => {
  const db = createDatabase({ dbPath: ':memory:' })
  t.after(() => db.close())
  const logs = new UsageLogsRepo(db)
  const now = Date.parse('2026-11-12T08:00:00Z')
  const hour = 3600000, day = 24 * hour
  for (const account of ['a', 'b', 'c']) {
    for (const [label, age, cost] of [['old', 6 * day, 8], ['week', 2 * day, 4], ['early', 4 * hour, 2], ['boundary', hour, 1], ['recent', 0, 0.5]]) {
      const id = `${account}-${label}`
      logs.insertSummary({ id, request_id: id, account_id: account, vm_id: `vm-${account}`,
        created_at: new Date(now - age).toISOString(), status: 200, input_tokens: cost * 100,
        output_tokens: cost * 10, cache_read_tokens: cost * 20, total_cost: cost })
    }
  }
  const stats = logs.accountUsageStats({ now, accountWindows: [
    { account_id: 'a', vm_id: 'vm-a', reset_5h: new Date(now + 4 * hour).toISOString(), reset_7d: new Date(now + 6 * day).toISOString() },
    { account_id: 'b', vm_id: 'vm-b', reset_5h: new Date(now - hour).toISOString(), reset_7d: new Date(now - day).toISOString() },
    { account_id: 'c', vm_id: 'vm-c', reset_5h: 'invalid', reset_7d: null },
  ] })
  const [a, b, c] = stats.accounts
  for (const row of [a, b]) {
    assert.equal(row.window_5h_cost, 1.5)
    assert.equal(row.window_5h_tokens, 195)
    assert.equal(row.window_5h_requests, 2)
    assert.equal(row.window_7d_cost, 3.5)
    assert.equal(row.window_7d_requests, 3)
    assert.equal(row.window_7d_success, 3)
    assert.equal(row.total_cost, 15.5)
    assert.equal(row.today_cost, 3.5)
    assert.equal(row.window_5h_start, new Date(now - hour).toISOString())
  }
  assert.equal(c.window_5h_cost, 3.5)
  assert.equal(c.window_7d_cost, 15.5)
  assert.equal(stats.window_5h.total_cost, 6.5)
  assert.equal(stats.window_7d.total_cost, 22.5)
})

test('usage API forwards stored today, window and total dollar amounts', async t => {
  const { buildUsage } = await import('../../src/lib/admin/panel-api.mjs')
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-api-ledger-'))
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  const cost = { account_id: 'fixture-a', total_cost: 22.5, today_cost: 1.25,
    window_5h_cost: 2.5, window_7d_cost: 8.75, tokens: 1200 }
  const response = buildUsage({
    cfg: { paths: { project } },
    accountQuota: { snapshot: () => ({ accounts: [{ account_id: 'fixture-a' }] }) },
    requestLog: { accountUsageStats: () => ({ accounts: [cost], total: {} }) },
  })
  for (const key of ['total_cost', 'today_cost', 'window_5h_cost', 'window_7d_cost']) {
    assert.equal(response.data.accounts[0][key], cost[key], key)
  }
})

test('request summary retains cost with SQL and classified filters', async t => {
  const { UsageLogsView } = await import('../../src/lib/db/repos/usage-logs-view.mjs')
  const db = createDatabase({ dbPath: ':memory:' })
  t.after(() => db.close())
  const logs = new UsageLogsRepo(db)
  for (const [id, model, cost] of [['first', 'gpt-fixture', 1.25], ['second', 'gpt-fixture', 2.5], ['other', 'other-fixture', 100]]) {
    logs.insertSummary({ id, request_id: id, created_at: '2026-11-12T08:00:00.000Z',
      model, status: 200, input_tokens: 10, total_cost: cost })
  }
  for (const mutedErrorClasses of [[], ['auth'], ['auth', 'overload']]) {
    const view = new UsageLogsView(db, { mutedErrorClasses })
    const summary = view.summary({ model: 'gpt-fixture' })
    assert.equal(summary.totalCost, 3.75)
    assert.equal(managementPayload(summary).totalCost, 3.75)
    assert.equal(summary.totalRequests, 2)
  }
})

test('restored Claude accounts use the shipped original price snapshot for cost display', async () => {
  const { calculateCost } = await import('../../src/lib/admin/usage-estimate.mjs')
  const cost = calculateCost({ input_tokens: 1000, output_tokens: 100, cache_read_tokens: 500 }, 'claude-sonnet-4')
  assert.equal(cost.known, true)
  assert.ok(cost.total_cost > 0)
})

test('capacity uses only visible slots and measures the selected model with priced requests', (t) => {
  const db = createDatabase({ dbPath: ':memory:' })
  t.after(() => db.close())
  const logs = new UsageLogsRepo(db)
  const hour = 3_600_000
  const now = Date.parse('2026-11-12T08:00:00Z')
  for (const [id, vm_id, requested_model, age, total_cost] of [
    ['dated', 'visible', 'other', 6 * hour, 2],
    ['chosen', 'visible', 'selected', hour, 3],
    ['newer', 'visible', 'other', 0, 4],
    ['hidden', 'hidden', 'selected', hour, 8],
  ]) {
    logs.insertSummary({
      id, request_id: id, vm_id, requested_model, total_cost, status: 200,
      created_at: new Date(now - age).toISOString(), duration_ms: 30_000,
    })
  }
  assert.deepEqual(logs.residentCapacityUsage([{
    id: 'visible', reset_5h: now + hour, reset_7d: now + hour,
    client_account: { quota_observed_at: now - 1000 },
  }], { now, model: 'selected' }).map((row) => ({ ...row })), [{
    vm_id: 'visible', window_5h_cost: 3, window_7d_cost: 5, unobserved_cost: 4,
    model_cost: 3, model_ms: 30_000, model_requests: 1,
  }])
})
