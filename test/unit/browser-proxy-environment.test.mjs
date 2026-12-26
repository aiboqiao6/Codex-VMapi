import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { environmentFromProxyGeo, syncBrowserEnvironment, proxyBindingHash } from '../../src/lib/browser/proxy-environment.mjs'
import { ProxyPool } from '../../src/lib/vm/proxy-pool.mjs'
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-env-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  const vm = { id: 'vm-99', status: 'stopped', browser_environment: { schema: 1, network_policy: 2 },
    timezone: 'UTC', timezone_source: 'manual', locale: 'zh_CN.UTF-8', region: 'manual',
    fingerprint: {}, proxy: { id: 'px-test', url: 'socks5://127.0.0.1:1080' } }
  fs.writeFileSync(path.join(root, 'vms/vm-99.json'), JSON.stringify(vm))
  return { root, vm }
}
test('Docker locale, region and timezone follow the selected proxy', () => {
  const jp = environmentFromProxyGeo({ country_code: 'JP', region: 'Tokyo', timezone: 'Asia/Tokyo', ip: '203.0.113.4' })
  assert.equal(jp.locale, 'ja_JP.UTF-8')
  assert.equal(environmentFromProxyGeo({country_code:'CN',region:'Shanghai',timezone:'Asia/Shanghai'}).locale,'zh_CN.UTF-8')
  assert.equal(jp.region, 'JP/Tokyo')
  assert.equal(jp.timezone, 'Asia/Tokyo')
  assert.throws(() => environmentFromProxyGeo({ country_code: 'US', timezone: '' }), /时区/)
  assert.throws(() => environmentFromProxyGeo({ timezone: 'UTC' }), /国家/)
})
test('browser environment overrides manual values and ignores legacy follow toggle', async t => {
  const { root, vm } = fixture(t)
  const result = await syncBrowserEnvironment(root, {
    followProxyTimezoneEnabled: () => false,
    getProxyByIdWithAuth: () => ({ geo: { country_code: 'DE', region: 'Hesse', timezone: 'Europe/Berlin', ip: '203.0.113.5' } }),
  }, vm.id, { detect: false })
  assert.equal(result.ok, true)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', vm.id + '.json')))
  assert.equal(saved.locale, 'de_DE.UTF-8')
  assert.equal(saved.region, 'DE/Hesse')
  assert.equal(saved.timezone_source, 'proxy_geo')
  assert.equal(saved.fingerprint.timezone, 'Europe/Berlin')
  assert.equal(saved.proxy_environment.binding_hash, proxyBindingHash(vm.proxy))
})
test('missing proxy location blocks environment preparation without fabricating UTC', async t => {
  const { root, vm } = fixture(t)
  const result = await syncBrowserEnvironment(root, { getProxyByIdWithAuth: () => ({}) }, vm.id, { detect: false })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'proxy_environment_unknown')
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', vm.id + '.json')))
  assert.equal(saved.proxy_environment, undefined)
})
test('proxy metadata lookup happens at bind, never when cached startup data is requested', async t => {
  const { root, vm } = fixture(t)
  let queries = 0
  const pool = { getProxyByIdWithAuth: () => ({}), detectGeo: async () => {
    queries++; return { ok: true, geo: { country_code: 'US', region: 'California', timezone: 'America/Los_Angeles', ip: '203.0.113.7' } }
  } }
  assert.equal((await syncBrowserEnvironment(root, pool, vm.id, { detect: false })).ok, false)
  assert.equal(queries, 0)
  assert.equal((await syncBrowserEnvironment(root, pool, vm.id)).ok, true)
  assert.equal(queries, 1)
})

test('existing browser environments cannot change their live process environment silently', async t => {
  const { root, vm } = fixture(t)
  vm.status = 'running'
  fs.writeFileSync(path.join(root, 'vms', vm.id + '.json'), JSON.stringify(vm))
  const result = await syncBrowserEnvironment(root, {
    getProxyByIdWithAuth: () => ({ geo: { country_code: 'JP', timezone: 'Asia/Tokyo', region: 'Tokyo' } }),
  }, vm.id, { detect: false })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'browser_environment_requires_stop')
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vms', vm.id + '.json'))).timezone, 'UTC')
})
test('an IPv6-only location is usable without an IPv4 geolocation record',async t=>{
  for(const metadata of [
    {geo:{error:'IPv4 unavailable'},geo_v6:{country_code:'JP',timezone:'Asia/Tokyo',region:'Tokyo'}},
    {geo_error:'IPv4 unavailable',geo_v6_country_code:'JP',geo_v6_timezone:'Asia/Tokyo',geo_v6_region:'Tokyo'},
  ]) {
    const {root,vm}=fixture(t)
    const result=await syncBrowserEnvironment(root,{getProxyByIdWithAuth:()=>metadata},vm.id,{detect:false})
    assert.equal(result.ok,true);assert.equal(result.timezone,'Asia/Tokyo');assert.equal(result.locale,'ja_JP.UTF-8')
  }
})
test('browser startup reads geography from the real pool even though auth rows contain no location',async t=>{
  const {root,vm}=fixture(t)
  const pool=new ProxyPool({dataDir:path.join(root,'data'),
    geoLookup:async()=>({ok:true,geo:{ip:'203.0.113.2',country_code:'JP',region:'Tokyo',timezone:'Asia/Tokyo'}}),
    geoV6Lookup:async()=>({ok:false,error:'IPv6 unavailable'}),
  })
  pool.stopScheduler()
  const id=pool.importLines('127.0.0.1:1080').items[0].id
  await pool.detectGeo(id,{force:true})
  vm.proxy=pool.getProxyByIdWithAuth(id)
  fs.writeFileSync(path.join(root,'vms',vm.id+'.json'),JSON.stringify(vm))
  assert.equal(vm.proxy.geo,undefined)
  const result=await syncBrowserEnvironment(root,pool,vm.id,{detect:false})
  assert.equal(result.ok,true);assert.equal(result.timezone,'Asia/Tokyo')
})

