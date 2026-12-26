import test from 'node:test'
import assert from 'node:assert/strict'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { ProxyPool } from '../../src/lib/vm/proxy-pool.mjs'
import { yamlCoreConfig } from '../../src/lib/vm/proxy-yaml-core.mjs'
import { pickCodexSlots, isCodexSlotParked } from '../../src/lib/pool/codex-slot-pool.mjs'

function fixture(t) {
  const db = createDatabase({ dbPath: ':memory:' })
  const configs = [], stops = []
  const core = {
    async ensure(batch, rows) {
      configs.push(yamlCoreConfig(rows))
      return { ok: !core.fail, error: 'proxy_core_start_failed' }
    },
    stop(batch) { stops.push(batch) },
  }
  const pool = new ProxyPool({ db, yamlCore:core })
  t.after(() => { pool.stopScheduler(); db.close() })
  return { pool, core, configs, stops }
}
const yaml = 'proxies:\n - {name: Exit, type: http, server: exit.example, port: 8080}\n - {name: Other, type: http, server: other.example, port: 8081}'
const via = id => ({ route_mode: 'pool_proxy', relay_proxy_id: id })

test('import routes through an existing authenticated SOCKS relay and restores by id', async t => {
  const { pool, configs } = fixture(t)
  const relay = pool.importLines('socks5://foo:secret@relay.example:1080').items[0]
  const opts = { routeMode: 'pool_proxy', relayProxyId: relay.id }
  const created = await pool.importYaml(yaml, opts)
  assert.equal(created.items[0].relay_proxy_id,relay.id)
  assert.ok(!JSON.stringify(created).includes('secret'))
  assert.ok(!pool.state.proxies.at(-1).native_config.includes('secret'))
  assert.equal((await pool.importYaml(yaml,opts)).added,0)
  pool.reload()
  await pool.restoreYamlProxies()
  for (const cfg of [configs[0], configs.at(-1)]) {
    const exit = cfg.proxies.find(p=>p.server==='exit.example')
    const hop = cfg.proxies.find(p=>p.name===exit['dialer-proxy'])
    assert.equal(hop.server,'relay.example')
    assert.equal(hop.password,'secret')
    assert.equal(cfg.listeners.length,2)
  }
  assert.equal(pool.remove(relay.id).ok,false)
  assert.equal(pool.setEnabled(relay.id,false).ok,false)
  assert.equal(pool.update(relay.id,{port:9999}).ok,false)
})

test('editing one exit keeps the shared core running, rejects loops, and rolls back failed changes', async t=>{
  const {pool,core,configs,stops}=fixture(t)
  const [exit,relay]=(await pool.importYaml(yaml)).items
  assert.equal((await pool.update(exit.id,via(exit.id))).ok,false)
  const result=await pool.update(exit.id,via(relay.id))
  assert.equal(result.ok,true)
  assert.equal(result.proxy.relay_proxy_id,relay.id)
  assert.equal(stops.length,0)
  const cfg=configs.at(-1)
  const out=cfg.proxies.find(p=>p.server==='exit.example')
  assert.equal(cfg.proxies.find(p=>p.name===out['dialer-proxy']).port,relay.port)
  assert.equal((await pool.update(relay.id,via(exit.id))).ok,false)
  core.fail=true
  assert.equal((await pool.update(exit.id,{route_mode:'direct'})).ok,false)
  assert.equal(pool.snapshot().proxies.find(p=>p.id===exit.id).relay_proxy_id,relay.id)
})

test('plain SOCKS exits can switch relay and switch back without losing credentials',async t=>{
  const {pool}=fixture(t)
  const [exit,a,b]=pool.importLines('socks5://alice:keep@exit.example:1080\na.example:1080\nb.example:1080').items
  for(const relay of [a,b]) assert.equal((await pool.update(exit.id,via(relay.id))).proxy.relay_proxy_id,relay.id)
  assert.equal((await pool.update(exit.id,{route_mode:'direct'})).ok,true)
  assert.equal(pool.getProxyByIdWithAuth(exit.id).password,'keep')
  assert.equal(pool.getProxyByIdWithAuth(exit.id).host,'exit.example')
})

test('missing, failed, disabled and cross-owner relays never fall back to direct',async t=>{
  const {pool,configs}=fixture(t)
  const [exit,a,b]=pool.importLines('exit.example:1080\na.example:1080\nb.example:1080').items
  pool.setEnabled(a.id,false)
  pool.state.proxies.find(r=>r.id===b.id).status='fail'
  const other=pool.importLines('example.net:1080',{ownerUserId:'other'}).items[0]
  for(const id of ['', 'missing', a.id,b.id,other.id]){
    assert.equal((await pool.update(exit.id,via(id))).ok,false)
    await assert.rejects(pool.importYaml(yaml,{routeMode:'pool_proxy',relayProxyId:id}))
  }
  assert.equal(configs.length,0)
})

test('manual Pelican bypasses cooldown only for the pinned turn and does not clear ordinary protection',()=>{
  const now=Date.now()
  const vm={id:'vm-test',family:'codex',platform:'openai',status:'running',has_token:true,
    resident_protection:{login_at:now-1},manual_cooldown:{reason:'manual',until:null}}
  const pin=(row,manualPelican)=>pickCodexSlots([row],{now,pin:row.id,manualPelican})
  assert.deepEqual(pin(vm,true).ids,[vm.id])
  assert.equal(pin(vm,false).error,'account_cooldown')
  assert.ok(isCodexSlotParked(vm,now))
  assert.deepEqual(pin({...vm,maintenance:true},true).ids,[])
  const clean={...vm,resident_protection:null,manual_cooldown:null}
  for(const quota of [
    {utilization_5h:0.92}, {utilization_7d:1}, {codex_limited_until:new Date(now+60000).toISOString()},
  ]){
    const limited={...clean,...quota}
    assert.deepEqual(pin(limited,true).ids,[vm.id])
    assert.equal(isCodexSlotParked(limited,now,null,{manualPelican:true}),false)
    assert.equal(pin(limited,false).error,'quota_exhausted')
    assert.deepEqual(pickCodexSlots([limited],{now,manualPelican:true}).ready,[])
  }
})

test('line imports use selected relay with SOCKS5 credentials',async t=>{
  const {pool,configs}=fixture(t)
  const [relay]=pool.importLines('a.example:1080').items
  const result=await pool.importLines('socks5://alice:pass@exit.example:1080',{routeMode:'pool_proxy',relayProxyId:relay.id})
  assert.equal(result.items[0].relay_proxy_id,relay.id)
  const out=configs.at(-1).proxies.find(p=>p.server==='exit.example')
  assert.equal(out.password,'pass')
  assert.equal(out['dialer-proxy'],'relay-'+relay.id)
  const restored=await pool.update(result.items[0].id,{route_mode:'direct'})
  assert.equal(restored.proxy.host,'exit.example')
  assert.equal(pool.getProxyByIdWithAuth(restored.proxy.id).password,'pass')
  assert.throws(()=>pool.importLines('bad.example:1080',{relayProxyId:relay.id}), {code:'invalid_proxy_route_mode'})
})
