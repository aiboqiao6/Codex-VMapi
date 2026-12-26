import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { residentCooldownActive } from '../../src/lib/pool/resident-account-policy.mjs'

test('account cooldown routes apply existing policy and clear recoverable state in one call', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-cooldown-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  const file = path.join(root, 'vms/vm-test.json')
  const now = Date.now()
  const vm = { id: 'vm-test', platform: 'openai', family: 'codex', status: 'running', schedulable: true,
    resident_protection: { login_at: now - 300_000, reached_5h_reset_at: now - 5000 } }
  fs.writeFileSync(file, JSON.stringify(vm))
  let response, input
  const handle = createPanelHandler({
    cfg: { paths: { project: root } },
    routingConfig: { codex: { account_testing: { retest_interval_hours: 6 } } },
    requireAuth(req) { req.panelRole = 'admin'; req.apiKeyKind = 'master'; return true },
    readBody: async () => input,
    json(_res, status, body) { response = { status, body }; return true },
  })
  async function update(reason, suffix = '', status = 200) {
    input = { reason }
    await handle({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/vm-test/cooldown' + suffix))
    assert.equal(response.status, status, JSON.stringify(response.body))
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  assert.equal((await update('manual')).manual_cooldown.until, null)
  await update('protection', '', 400)
  const degraded = await update('degraded')
  assert.equal(degraded.account_health.status, 'degraded')
  assert.ok(degraded.resident_protection.cleared_at >= now)
  assert.equal(Date.parse(degraded.account_health.next_test_at) - Date.parse(degraded.account_health.updated_at), 6 * 3600_000)
  fs.writeFileSync(file, JSON.stringify({ ...degraded, maintenance: true, schedulable: false,
    schedule_disabled_reason: 'disabled', schedule_manual: true }))
  const recovered = await update(null, '/clear')
  assert.equal(recovered.maintenance, false)
  assert.equal(recovered.schedule_disabled_reason, null)
  assert.equal(recovered.resident_protection.login_at, vm.resident_protection.login_at)
  assert.equal(residentCooldownActive(recovered), false)
  assert.equal(residentCooldownActive(recovered, now + 5 * 3600_000), false)
  const maintenance = await update('maintenance')
  assert.equal(maintenance.maintenance, true)
  assert.equal(residentCooldownActive(maintenance, now + 6 * 3600_000), true)
  assert.equal((await update('resume')).maintenance, false)
  assert.equal(recovered.account_health, null)
  assert.equal(recovered.schedulable, true)

  fs.writeFileSync(file, JSON.stringify({ ...vm, account_health: { status: 'login_required' } }))
  assert.equal((await update(null, '/clear')).account_health.status, 'login_required')
})

test('restore applies only to this login, preserves fresh quota and wakes a queued conversation', async t => {
  const { waitForOpenAICapacity, openAIWaiterCount } = await import('../../src/lib/pool/openai-account-runtime.mjs')
  const { markResidentAccountLogin } = await import('../../src/lib/pool/resident-account-policy.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-local-'))
  t.after(() => fs.rmSync(root,{recursive:true, force:true}))
  const file = path.join(root,'vms','vm-local.json')
  fs.mkdirSync(path.dirname(file))
  const now = Date.now()
  const quota = { codex_5h_used_percent: 98, codex_5h_reset_at: new Date(now+300000).toISOString() }
  const vm = {id:'vm-local', family:'codex', status:'running', schedulable:false, maintenance:true,
    resident_protection: {login_at:now-10000}, codex:{extra:quota},
    account_health:{status:'testing',trigger:'reauthorization',next_test_at:new Date(now+900000).toISOString()}}
  fs.writeFileSync(file,JSON.stringify(vm))
  const waiting = waitForOpenAICapacity({deadline:now+30000})
  const handle = createPanelHandler({
    cfg:{paths:{project:root}},routingConfig:{codex:{quota:{limit_5h:.95}}},
    requireAuth(req){req.panelRole='admin';req.apiKeyKind='master';return true},
    json(_res,status,body){assert.equal(status,200);assert.match(body.data.warning,/额度/);return true},
  })
  await handle({method:'POST'},{},new URL('http://localhost/api/panel/vms/vm-local/cooldown/clear'))
  assert.equal((await waiting).woken,true)
  assert.equal(openAIWaiterCount(),0)
  const restored = JSON.parse(fs.readFileSync(file))
  assert.equal(restored.schedulable,true)
  assert.equal(restored.maintenance,false)
  assert.equal(restored.account_health,null)
  assert.deepEqual(restored.codex.extra,quota)
  assert.equal(residentCooldownActive(restored),false)
  markResidentAccountLogin(restored,now+60000)
  assert.equal(residentCooldownActive(restored, now+60001),true)
})
