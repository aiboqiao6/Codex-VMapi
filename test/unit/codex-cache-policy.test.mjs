import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { contextEstimate, stickyDelay, replayClass, observeReplay, runway } from '../../src/lib/pool/codex-cache-policy.mjs'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { openAIWaiterCount, waitForOpenAICapacity, tryAcquireOpenAISlot } from '../../src/lib/pool/openai-account-runtime.mjs'

test('context cost includes tools, instructions and UTF-8; sticky waiting respects the configured cap', () => {
  assert.equal(contextEstimate({input:'abcd',instructions:'测试',tools:[]}),3)
  assert.equal(contextEstimate(null),0)
  assert.deepEqual([0,31999,32000,100000,300000,500000].map(n => stickyDelay(n)),
    [2000,2000,5000,15000,30000,45000])
  assert.equal(stickyDelay(600000,12000),12000)
  assert.equal(stickyDelay(600000,0),0)
})

test('measured replay costs only affect the same model, effort and context band', () => {
  const vm = { utilization_5h:.8, utilization_7d:.22 }
  const score = key => runway(vm, {limit_5h:.92,limit_7d:1}, 600000,key,Date.now(),false)
  const sample = {model:'example', reasoning:{effort:'high'}}
  const key = replayClass(sample,600000)
  const baseline = score(key)
  observeReplay(key,60,80)
  assert.ok(score(key)<baseline)
  assert.equal(score(replayClass({...sample,model:'other'},600000)),baseline)
  assert.equal(score(replayClass({model:'example'},600000)),baseline)
  assert.equal(score(replayClass(sample,150000)),baseline)
  observeReplay(key,90,5)
  assert.ok(score(key)<baseline)
})

test('busy-home waiters do not consume unrelated releases; aborted waiters are removed', async () => {
  const a=tryAcquireOpenAISlot('home'), b=tryAcquireOpenAISlot('other')
  const controller = new AbortController()
  const deadline = Date.now()+3000
  const home = waitForOpenAICapacity({deadline,home:'home',signal:controller.signal})
  const generic = waitForOpenAICapacity({deadline})
  b.release()
  assert.equal((await generic).woken,true)
  assert.equal(openAIWaiterCount(),1)
  controller.abort()
  assert.equal((await home).aborted,true)
  assert.equal(openAIWaiterCount(),0)
  a.release()
})

test('normal logs report routing, compaction and cold requests without recording request content', t => {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-cache-log-'))
  const store=new RequestLogStore({dataDir,mode:'normal'})
  t.after(()=>{store.repo.db.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  const ctx=store.start({method:'POST',headers:{},socket:{}},{protocol:'openai.responses',pathName:'/v1/responses'})
  const row=store.finish(ctx, {status:200, model:'test',via:'codex-kernel',input_tokens:100,cache_read_tokens:0,
    inbound_body:{input:'sensitive text'},cache_route:{route:'move',reason:'quota_exhausted',wait_ms:420,
      thread:'new',replay_tokens:1024,compact_tokens:77}})
  assert.ok(!JSON.stringify(row).includes('sensitive text'))
  const result=store.windowStats({since:new Date(Date.now()-60000).toISOString()})
  assert.equal(result.cache_hit_rate,0)
  assert.deepEqual(result.cache_routing,{samples:1,reused:0,borrowed:0,warm_backups:0,moves:1,cold:1,waited:1,consecutive:0,
    bridge_samples:1,rebuilds:1,replay_tokens:1024,compact_tokens:77,reasons:{quota_exhausted:1},threads:{switch:1}})
})
