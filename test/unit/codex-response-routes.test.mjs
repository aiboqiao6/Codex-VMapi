import test from 'node:test'
import assert from 'node:assert/strict'
import { rememberCodexResponse, resolveCodexResponse } from '../../src/lib/pool/codex-response-routes.mjs'

test('response account routing is isolated by project and API key and expires without exposing another scope', () => {
  const a = { apiKeyKind: 'managed', apiKeyRecord: { id: 'a' } },
    b = { apiKeyKind: 'managed', apiKeyRecord: { id: 'b' } }
  rememberCodexResponse('/project-one', a, 'resp-scoped', { vmId: 'vm-04', sessionId: 'session-a' }, 1000)
  assert.deepEqual(resolveCodexResponse('/project-one', a, 'resp-scoped', 1001), {
    vmId: 'vm-04',
    accountId: 'vm-04',
    sessionId: 'session-a',
  })
  assert.equal(resolveCodexResponse('/project-one', b, 'resp-scoped', 1001), null)
  assert.equal(resolveCodexResponse('/project-two', a, 'resp-scoped', 1001), null)
  assert.equal(resolveCodexResponse('/project-one', a, 'resp-scoped', 1000 + 30 * 60000), null)
})

test('response route cache has a hard bound and releases expired/old routes', () => {
  const req = { apiKeyKind: 'master' },
    root = '/bounded-response-routes'
  for (let i = 0; i < 4100; i++)
    rememberCodexResponse(root, req, `resp-${i}`, { vmId: 'vm-04', sessionId: 'same' }, 1000)
  assert.equal(resolveCodexResponse(root, req, 'resp-0', 1001), null)
  assert.equal(resolveCodexResponse(root, req, 'resp-4099', 1001).vmId, 'vm-04')
  rememberCodexResponse(root, req, 'resp-new', { vmId: 'vm-02' }, 1000 + 30 * 60000)
  assert.equal(resolveCodexResponse(root, req, 'resp-4099', 1000 + 30 * 60000), null)
})

test('a long live thread retains its scoped route but cannot exceed the retention cap', () => {
  const req = {apiKeyKind:'managed',apiKeyRecord:{id:'team'}}
  for (const ttl of [7200000,14400000,999999999]) {
    rememberCodexResponse('/long', req, 'resp1', {vmId:'vm-01', retentionMs:ttl}, 1000)
    assert.equal(!!resolveCodexResponse('/long',req,'resp1',3601000),ttl <= 14400000)
    assert.equal(resolveCodexResponse('/long',req,'resp1',14401000),null)
  }
})

test('tool routing and backup affinity are scoped, bounded by expiry and ignore historical tool results',async()=>{
  const {borrowedThread, rememberToolTurn,resolveToolTurn}=await import('../../src/lib/pool/codex-response-routes.mjs')
  const req={apiKeyKind:'managed',apiKeyRecord:{id:'A'}}
  const other={apiKeyKind:'managed',apiKeyRecord:{id:'B'}}
  const home={vmId:'vm-a', sessionId:'s-a',generation:1}
  const route={vmId:'vm-b',sessionId:'s-b',model:'gpt-5.4',tier:'priority'}
  const call={type:'function_call',call_id:'tool-1'}
  const body={input:[{type:'function_call_output',call_id:'tool-1',output:'ok'}]}
  rememberToolTurn('/test',req,'k1',[call],route,1000)
  assert.deepEqual(resolveToolTurn('/test',req,'k1',body,null,1100),route)
  assert.equal(resolveToolTurn('/test',other,'k1',body,null,1100),null)
  assert.equal(resolveToolTurn('/test',req,'k2',body,null,1100),null)
  assert.equal(resolveToolTurn('/test',req,'k1',{input:[...body.input,{role:'user'}]},null,1100),null)
  assert.equal(resolveToolTurn('/test',req,'k1',body,null,1801000),null)
  borrowedThread('/test',req,'k1',home,'vm-b','gpt-5.4','s-b',1000)
  assert.equal(borrowedThread('/test',req,'k1',home,'vm-b','gpt-5.4',null,1100),'s-b')
  assert.equal(borrowedThread('/test',other,'k1',home,'vm-b','gpt-5.4',null,1100),null)
  assert.equal(borrowedThread('/test',req,'k1',{...home,generation:2},'vm-b','gpt-5.4',null,1100),null)
  assert.equal(borrowedThread('/test',req,'k1',home,'vm-b','gpt-5.4',null,1801000),null)
})

test('self-contained tool history requires each parallel result exactly once, with no response reference',async()=>{
  const { canReplayToolHistory } = await import('../../src/lib/pool/codex-response-routes.mjs')
  const user = {role:'user',content:'go'}
  const a = {type:'function_call',call_id:'a',name:'echo',arguments:'{}'}
  const b = {type:'custom_tool_call',call_id:'b',name:'custom',input:'hi'}
  const x = {type:'function_call_output',call_id:'a',output:'done'}
  const y = {type:'custom_tool_call_output',call_id:'b',output:''}
  const input = [user,a,b,y,x]
  assert.equal(canReplayToolHistory({input}),true)
  assert.equal(canReplayToolHistory({input,previous_response_id:'resp1'}),false)
  for (const bad of [[x],[a,x],[user,x],[user,a,b,x],[user,a,x,x],[user,a,a,x],
    [user,x,a],[user,a,{...x,output:null}],[user,a,{...x,type:y.type}],[user,{type:'item_reference'},a,x]]) {
    assert.equal(canReplayToolHistory({input:bad}),false)
  }
})

test('a known parallel tool turn cannot replay a self-consistent but incomplete subset', async () => {
  const { rememberToolTurn, resolveToolTurn, canReplayToolHistory } = await import('../../src/lib/pool/codex-response-routes.mjs')
  const req = { apiKeyKind:'managed', apiKeyRecord:{id:'sample'} }
  const call = id => ({ type:'function_call', call_id:id, name:'echo', arguments:'{}' })
  const output = id => ({ type:'function_call_output', call_id:id, output:'result' })
  const user = { role:'user', content:'hello' }
  rememberToolTurn('/parallel',req,'session',[call('a'),call('b')],{vmId:'vm-a',model:'gpt-5.4'})
  const partial = {input:[user,call('a'),output('a')]}
  const route = resolveToolTurn('/parallel',req,'session',partial)
  assert.equal(canReplayToolHistory(partial,route),false)
  assert.equal(canReplayToolHistory({input:[user,call('a'),call('b'),output('b'),output('a')]},route),true)
})
