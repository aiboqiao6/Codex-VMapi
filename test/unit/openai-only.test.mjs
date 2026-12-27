import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { api, startGateway } from '../harness.mjs'
import { normalizeCodexRouting } from '../../src/lib/protocol/codex-route.mjs'
import { toCodexResponses } from '../../src/lib/protocol/codex-convert.mjs'
import { detectInboundPlatform } from '../../src/lib/protocol/platform-detect.mjs'
import { keyScopeFromRecord, keyAllowsVm, normalizeKeyScope } from '../../src/lib/admin/key-scope.mjs'
import { gatewayModelCatalog } from '../../src/lib/protocol/models.mjs'
import { isCodexVm } from '../../src/lib/vm/vm-kind.mjs'

test('retired protocol cannot be enabled by saved routing data', () => {
  const convert = { anthropic_to_codex: true }
  const routing = normalizeCodexRouting({convert, protocols: {'anthropic.messages': {enabled:true,mode:'convert'}}, clients:{claude_code:'allow'}})
  assert.equal(routing.protocols['anthropic.messages'], undefined)
  assert.equal(routing.clients.claude_code, undefined)
  assert.equal(routing.convert.anthropic_to_codex, undefined)
  assert.equal(toCodexResponses('anthropic.messages', {}, convert).ok, false)
  assert.equal(detectInboundPlatform('claude-sonnet-5').ok, false)
  assert.equal(toCodexResponses('openai.chat',{model:'gpt-5.4',messages:[{role:'user',content:'hi'}]},routing.convert).ok,true)
})
test('legacy records cannot be scheduled or broaden API key access', () => {
  const old = {id:'old',platform:'anthropic',family:'claude'}
  const key = {group_type:'anthropic',allowed_vms:['gpt']}
  assert.equal(isCodexVm({...old,codex_kernel:true}),false)
  assert.equal(keyAllowsVm({group_type:'all'},old),false)
  assert.equal(keyAllowsVm(keyScopeFromRecord(key),{platform:'openai',id:'gpt'}),false)
  assert.throws(()=>normalizeKeyScope(key),{code:'invalid_group_type'})
  assert.deepEqual(gatewayModelCatalog({groupType:keyScopeFromRecord(key).group_type}).data,[])
})
test('removed HTTP routes are unavailable and only OpenAI models are listed', async t=>{
  const gw = await startGateway({env:{KIN_KERNEL_BIN:process.execPath}})
  t.after(async()=>{await gw.stop();fs.rmSync(gw.project,{recursive:true,force:true})})
  for(const path of ['/messages','/v1/messages','/messages/count_tokens','/v1/messages/count_tokens','/admin/vm/claude-code/update','/api/panel/health-probe']){
    const result=await api(gw,'POST',path,{body:{model:'gpt-5.4'}})
    assert.equal(result.status,404,path)
  }
  const result=await api(gw,'GET','/v1/models')
  assert.equal(result.status,200)
  assert.ok(result.json.data.length>0)
  assert.ok(result.json.data.every(m=>m.owned_by==='openai'))
})

import { PoolScheduler } from '../../src/lib/pool/pool-scheduler.mjs'
import { tryAcquireOpenAISlot, waitForOpenAICapacity } from '../../src/lib/pool/openai-account-runtime.mjs'

test('panel stream follows the active Codex reservation and waiter queues', async t => {
  const pool = new PoolScheduler({ projectRoot: '/tmp' })
  let changes = 0
  const onChange = () => { changes++ }
  pool.on('change', onChange)
  const lease = tryAcquireOpenAISlot('vm-count')
  t.after(() => { lease?.release(); pool.off('change', onChange) })
  assert.equal(pool.seatSnapshot().seats['vm-count']?.inflight, 1)
  assert.equal(pool.vmInflight.get('vm-count'), 1)
  const pending = waitForOpenAICapacity({ deadline:Date.now()+3000, home:'vm-count' })
  assert.equal(pool.seatSnapshot().global_queue_depth, 1)
  lease.release()
  assert.equal((await pending).woken, true)
  assert.equal(pool.seatSnapshot().seats['vm-count']?.inflight ?? 0, 0)
  assert.equal(pool.seatSnapshot().global_queue_depth, 0)
  assert.ok(changes >= 3)
})

test('LAN gateway excludes retired endpoints and fresh slots have no legacy credentials', async (t) => {
  const { apiRouteAllowed } = await import('../../scripts/host/lan-api.mjs')
  const { seedFreshCliHome } = await import('../../src/lib/vm/vm-recreate.mjs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  for (const path of ['/v1/messages', '/v1/messages/count_tokens', '/v1/alpha/search']) {
    assert.equal(apiRouteAllowed('POST', path), false, path)
  }
  assert.equal(apiRouteAllowed('POST', '/v1/responses'), true)
  const root = fs.mkdtempSync(join(tmpdir(), 'codex-home-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { homeDir } = seedFreshCliHome(root, { id: 'gpt1', platform: 'openai', codex_backend: 'official_native' })
  assert.equal(fs.statSync(homeDir).isDirectory(), true)
  assert.equal(fs.existsSync(join(homeDir, '.claude')), false)
})
