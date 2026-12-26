import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startGateway, api, seedVm } from '../harness.mjs'
import { saveAccountReview } from '../../src/lib/admin/account-review.mjs'

test('manual review inbox persists output and only the current verdict releases quarantine', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-human-review-'))
  const vm = seedVm({ project })
  vm.schedulable = false
  vm.account_health = { status: 'review_required', review_id: 'result-e2e', revision: 'rev1' }
  fs.writeFileSync(path.join(project, 'vms', `${vm.id}.json`), JSON.stringify(vm))
  saveAccountReview(project, vm.id, { id: 'result-e2e', text: '<svg>pelican</svg>', model: 'test' })
  const gw = await startGateway({ project })
  try {
    const inbox = await api(gw, 'GET', '/api/panel/account-reviews')
    assert.equal(inbox.status, 200, inbox.text)
    assert.equal(inbox.json.data.items[0].review_id, 'result-e2e')
    assert.equal(inbox.json.data.items[0].text, undefined)
    const output = await api(gw, 'GET', `/api/panel/vms/${vm.id}/account-review`)
    assert.equal(output.json.data.text, '<svg>pelican</svg>')
    const endpoint = `/api/panel/vms/${vm.id}/account-review`
    const stale = await api(gw, 'POST', endpoint, { body: { review_id: 'old', verdict: 'healthy' } })
    assert.equal(stale.status, 409, stale.text)
    const verdict = await api(gw, 'POST', endpoint, { body: { review_id: 'result-e2e', verdict: 'healthy' } })
    assert.equal(verdict.status, 200, verdict.text)
    assert.equal(verdict.json.data.account_health.status, 'healthy')
    assert.deepEqual((await api(gw, 'GET', '/api/panel/account-reviews')).json.data.items, [])
    assert.equal(JSON.parse(fs.readFileSync(path.join(project, 'vms', `${vm.id}.json`))).schedulable, false)
    const replay = await api(gw, 'POST', endpoint, { body: { review_id: 'result-e2e', verdict: 'healthy' } })
    assert.equal(replay.status, 409)
  } finally {
    await gw.stop()
  }
})

test('account test policy and priority persist; runtime change cannot interrupt a running account', async () => {
  const gw = await startGateway()
  try {
    const endpoint = '/api/panel/vms/vm-sim-01'
    const policy = await api(gw, 'PATCH', endpoint, { body: { account_testing_enabled: false } })
    assert.equal(policy.status, 200, policy.text)
    const record = () => JSON.parse(fs.readFileSync(path.join(gw.project, 'vms', 'vm-sim-01.json')))
    assert.equal(record().account_testing_enabled, false)
    const invalid = await api(gw, 'PATCH', endpoint, { body: { account_testing_enabled: 'yes' } })
    assert.equal(invalid.status, 400)
    const priority = await api(gw, 'PATCH', endpoint, { body: { schedule_level: 7 } })
    assert.equal(priority.status, 200, priority.text)
    const runtime = await api(gw, 'PATCH', endpoint, { body: { runtime_type: 'kvm' } })
    assert.equal(runtime.status, 409, runtime.text)
    assert.equal(runtime.json.error.code, 'runtime_change_requires_stop')
    assert.notEqual(record().runtime?.type, 'kvm')
    const params = await api(gw, 'PUT', '/api/panel/routing', {
      body: { codex: { account_testing: { retest_interval_hours: 48, minimum_confidence: 0.9 } } },
    })
    assert.equal(params.status, 200, params.text)
    const defaults = await api(gw, 'GET', '/api/panel/test-models?platform=openai')
    assert.equal(defaults.json.data.account_testing.minimum_confidence, 0.9)
  } finally {
    await gw.stop()
  }
})

test('a manually unscheduled account can still execute its diagnostic through normal account admission', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-test-switch-'))
  const vm = seedVm({ project })
  vm.schedulable = false
  vm.schedule_manual = true
  vm.schedule_disabled_reason = 'disabled'
  fs.writeFileSync(path.join(project, 'vms', `${vm.id}.json`), JSON.stringify(vm))
  const gw = await startGateway({ project, env: { KIN_KERNEL_BIN: process.execPath, KIN_DOCKER_BIN: '/usr/bin/true' } })
  try {
    const result = await api(gw, 'POST', `/api/panel/vms/${vm.id}/test-chat`, {
      body: { model: 'claude-haiku-4-5-20251001', prompt: 'test without changing operator scheduling', max_tokens: 64 },
    })
    assert.equal(result.status, 200, result.text)
    assert.equal(result.json.data.ok, true, result.text)
    const saved = JSON.parse(fs.readFileSync(path.join(project, 'vms', `${vm.id}.json`)))
    assert.equal(saved.schedulable, false)
    assert.equal(saved.schedule_manual, true)
  } finally {
    await gw.stop()
  }
})

test('a JSON inference error persists its actual message for inline logs', async () => {
  const gw = await startGateway()
  try {
    const failed = await api(gw, 'POST', '/v1/responses', {
      body: { model: 'gpt-5.4', input: 'no available GPT account', stream: false },
    })
    assert.ok(failed.status >= 400, failed.text)
    const logs = await api(gw, 'GET', '/api/panel/usage-logs?include_muted=1')
    assert.equal(logs.status, 200, logs.text)
    const row = logs.json.data.logs.find((entry) => entry.endpoint === '/v1/responses')
    assert.ok(row, logs.text)
    assert.equal(row.errorMessage, failed.json.error.message)
    const alerts = await api(gw, 'GET', '/api/panel/account-alerts')
    assert.equal(alerts.status, 200, alerts.text)
    assert.equal(alerts.json.data.items[0].type, 'no_available_accounts')
    const dismissed = await api(gw, 'POST', '/api/panel/account-alerts', { body: { id: alerts.json.data.items[0].id } })
    assert.equal(dismissed.status, 200, dismissed.text)
    assert.equal((await api(gw, 'GET', '/api/panel/account-alerts')).json.data.items.length, 0)
  } finally {
    await gw.stop()
  }
})
