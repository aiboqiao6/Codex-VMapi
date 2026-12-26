import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AccountTestBatch } from '../../src/lib/admin/account-test-batch.mjs'
const body = { vm_ids: ['vm-01', 'vm-02'], model: 'test', prompt: 'draw', reasoning_effort: 'high' }
function fixture(t, runTest) {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-test-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 const reviews=[];const options={root, readVm:id=>({id,codex_backend:'official_native'}),runTest,review:async id=>reviews.push(id)}
 return { manager:new AccountTestBatch(options),options,reviews }
}
test('runs independently of polling/browser lifetime and publishes reviews after the entire batch',async t=>{
 let release; const gate=new Promise(r=>{release=r});const calls=[]
 const f=fixture(t,async id=>{calls.push(id);if(id==='vm-02')await gate;return {ok:true,text:'full result',log:[],duration_ms:1}})
 f.manager.start(body);await new Promise(r=>setImmediate(r));assert.deepEqual(calls,body.vm_ids);assert.deepEqual(f.reviews,[])
 assert.equal(f.manager.snapshot().items[0].result,undefined);assert.equal(f.manager.snapshot({results:true}).items[0].result.text,'full result')
 assert.throws(()=>f.manager.start(body),{status:409});release();await f.manager.done
 assert.deepEqual(f.reviews,body.vm_ids);assert.equal(f.manager.snapshot().status,'completed')
})
test('explicit stop cancels queued work and preserves finished results',async t=>{
 const f=fixture(t,async(id,job,signal)=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve({ok:false,log:[],duration_ms:0}),{once:true})))
 f.manager.start(body);f.manager.cancel();await f.manager.done;assert.equal(f.manager.snapshot().status,'cancelled');assert.ok(f.manager.snapshot().items.every(i=>i.state==='cancelled'))
})
test('controller restart retains results and marks unfinished work instead of replaying',async t=>{
 const f=fixture(t,async()=>({ok:true,text:'done',log:[],duration_ms:1}));f.manager.start(body);await f.manager.done
 f.manager.job.status='running';f.manager.job.items[1].state='running';f.manager.save()
 const restored=new AccountTestBatch({...f.options,runTest:()=>assert.fail('must not replay')})
 assert.equal(restored.snapshot().status,'interrupted');assert.equal(restored.snapshot({results:true}).items[0].result.text,'done')
})

test('invalid and missing accounts are rejected before starting any test',async t=>{
 const f=fixture(t,()=>assert.fail('must not run'))
 for(const patch of [{vm_ids:['vm-01','vm-01']},{prompt:''},{reasoning_effort:'invalid'},{vm_ids:['../bad']}])assert.throws(()=>f.manager.start({...body,...patch}),{status:400})
 assert.equal(f.manager.snapshot(),null)
})

test('a closed HTTP browser connection cannot cancel controller-owned work',async t=>{
 const http=await import('node:http');let release
 const gate=new Promise(resolve=>{release=resolve})
 const f=fixture(t,async()=>{await gate;return {ok:true,text:'complete',log:[],duration_ms:1}})
 const server=http.createServer((req,res)=>{
  f.manager.start({...body,vm_ids:['vm-01']})
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({accepted:true}))
 })
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close())
 await new Promise((resolve,reject)=>{const request=http.get(`http://127.0.0.1:${server.address().port}`,res=>{res.resume();res.once('end',resolve)});request.once('error',reject)})
 assert.equal(f.manager.snapshot().status,'running');release();await f.manager.done
 assert.equal(f.manager.snapshot().status,'completed');assert.deepEqual(f.reviews,['vm-01'])
})

test('retired API key and Claude accounts are rejected before submitting a test', t => {
  const { manager, options } = fixture(t, () => assert.fail('must not run'))
  assert.throws(() => manager.start({ ...body, providers: [{ id: 'ep_fixture' }] }), { status: 400 })
  const old = new AccountTestBatch({ ...options, readVm: () => ({ claude_backend: 'original_cli' }) })
  assert.throws(() => old.start(body), { status: 400 })
  assert.equal(manager.snapshot(), null)
})

test('parallel mode overlaps accounts and forwards the selected failure policy', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const calls = []
  const { manager } = fixture(t, async (id, job) => {
    calls.push([id, job.failure_policy])
    await gate
    return { ok: false, log: [], duration_ms: 1 }
  })
  manager.start({ ...body, mode: 'parallel', failure_policy: 'keep' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [['vm-01', 'keep'], ['vm-02', 'keep']])
  release()
  await manager.done
  assert.equal(manager.snapshot().status, 'completed')
})

test('operator concurrency determines worker count and rejects invalid values', async (t) => {
  const calls = []
  const pending = []
  const { manager } = fixture(t, (id) => {
    calls.push(id)
    return new Promise((resolve) => pending.push(resolve))
  })
  const vm_ids = ['vm-01', 'vm-02', 'vm-03']
  for (const concurrency of [0, 101, 1.5, '2'])
    assert.throws(() => manager.start({ ...body, vm_ids, concurrency }), { status: 400 })
  const job = manager.start({ ...body, vm_ids, concurrency: 2 })
  assert.equal(job.concurrency, 2)
  assert.deepEqual(calls, vm_ids.slice(0, 2))
  pending.shift()({ ok: false })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, vm_ids)
  for (const finish of pending) finish({ ok: false })
  await manager.done
})
