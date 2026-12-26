import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { orderCodexSessionSlots, codexAccountStatus } from '../../src/lib/pool/codex-slot-pool.mjs'
import { evaluateOpenAIQuotaGate } from '../../src/lib/pool/openai-quota-policy.mjs'
import { holdOpenAIAccount, resetOpenAIAccountRuntime, tryAcquireOpenAISlot } from '../../src/lib/pool/openai-account-runtime.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { summarizeVm } from '../../src/lib/vm/vm-registry.mjs'

const now = Date.parse('2026-09-17T12:00:00Z')
const slot = (id, rush = false, more = {}) => ({ id, status:'running', platform:'openai', family:'codex',
  codex_backend:'official_native', has_token:true, schedulable:true, max_concurrency:1,
  codex_dispatch: { rush, fast:false }, ...more })
const normal = slot('vm-normal')
const order = (rows, opts={}) => orderCodexSessionSlots(rows, { now, boundVmId:normal.id, ...opts }).ids
test.afterEach(resetOpenAIAccountRuntime)

test('rush overrides a warm ordinary home, local cooldown and off-hours; no mutation of timers', () => {
  const v = slot('vm-rush',true,{manual_cooldown:{reason:'manual',until:null},resident_protection:{login_at:now-1000},
    policy:{active_hours:{start:'20:00',end:'08:00',timezone:'UTC'}},utilization_5h:.98,utilization_7d:.99})
  assert.deepEqual(order([normal,v]),[v.id,normal.id])
  assert.equal(evaluateOpenAIQuotaGate(v,{},now).limited,false)
  v.codex_dispatch.rush=false
  assert.deepEqual(order([normal,v]),[normal.id])
  assert.equal(evaluateOpenAIQuotaGate(v,{},now).limited,true)
})
test('rush preserves both hard windows even with credits, 429, maintenance and degraded state',()=>{
  const v=slot('vm-rush',true,{codex_credits:{has_credits:true,fetched_at:new Date(now).toISOString()}})
  for(const patch of [{utilization_5h:1},{utilization_7d:1},{maintenance:true},{account_health:{status:'degraded'}},
    {account_health:{status:'login_required'}},{schedulable:false},{codex_limited_until:new Date(now+10000).toISOString()}])
    assert.deepEqual(order([normal,{...v,...patch}]),[normal.id])
  holdOpenAIAccount(v.id,{reason:'rate_limited',now,until:now+10000})
  assert.equal(codexAccountStatus(v,now),'cooldown')
  assert.deepEqual(order([normal,v]),[normal.id])
})
test('rush accounts retain affinity inside their tier and fall back only when busy',()=>{
  const a=slot('vm-a',true), b=slot('vm-b',true)
  const rows=[normal,a,b]
  assert.deepEqual(order(rows,{boundVmId:b.id}),[b.id,a.id,normal.id])
  const lease=tryAcquireOpenAISlot(b.id,{now})
  assert.deepEqual(order(rows,{boundVmId:b.id}),[a.id,normal.id])
  const second=tryAcquireOpenAISlot(a.id,{now})
  assert.deepEqual(order(rows),[normal.id])
  second.release(); lease.release()
})
test('per-account switches update independently and reject obsolete model and speed controls',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  fs.mkdirSync(path.join(root,'vms'))
  const file=path.join(root,'vms',normal.id+'.json')
  fs.writeFileSync(file,JSON.stringify({...normal,policy:{allowed_models:['gpt-5.4']}}))
  let input,status
  const handler=createPanelHandler({cfg:{paths:{project:root}},routingConfig:{codex:{}},
    requireAuth(req){req.panelRole='admin';req.apiKeyKind='master';return true},
    readBody:async()=>input,json(_res,code){status=code;return true}})
  const update=async payload=>{
    input=payload;status=null
    await handler({method:'PUT'}, {}, new URL('http://localhost/api/panel/vms/'+normal.id+'/codex-dispatch'))
    return status
  }
  const settings={rush:true,fast:true}
  for (const data of [null,[],{}, {model:'gpt-5.4'}, {...settings,model:'gpt-5.5'}, {rush:'yes'}, {speed:'fast'}, {fast:1}])
    assert.equal(await update(data),400)
  assert.equal(await update({fast:true}),200)
  assert.equal(await update({rush:true}),200)
  const saved=JSON.parse(fs.readFileSync(file))
  assert.deepEqual(summarizeVm(saved,root).codex_dispatch,settings)
  assert.equal(summarizeVm(saved,root).quota_policy.limit_5h,1)
  assert.equal(await update(normal.codex_dispatch),200)
  assert.equal(summarizeVm(JSON.parse(fs.readFileSync(file)),root).quota_policy.limit_5h,.95)
})

test('rush ignores local reauthorization waits but not a live rate-limit or review',()=>{
  const v=slot('vm-review',true,{account_health:{trigger:'reauthorization',status:'testing',next_test_at:new Date(now+300000).toISOString()}})
  assert.deepEqual(order([normal,v]),[v.id,normal.id])
  v.account_health={status:'review_required',trigger:'manual'}
  assert.deepEqual(order([normal,v]),[normal.id])
  v.account_health=null
  v.manual_cooldown={reason:'rate_limited',until:now+5000}
  assert.deepEqual(order([normal,v]),[normal.id])
})

test('an overlapping successful turn cannot lift an existing 429 hold', async()=>{
  const {reportOpenAIAttempt}=await import('../../src/lib/pool/openai-account-runtime.mjs')
  const rush = slot('vm-special',true)
  holdOpenAIAccount(rush.id,{reason:'rate_limited',now,until:now+60000})
  reportOpenAIAttempt(rush.id,'succeeded',50,now+1)
  assert.deepEqual(order([normal,rush]),[normal.id])
  assert.equal(codexAccountStatus(rush,now+60001),'normal')
})
