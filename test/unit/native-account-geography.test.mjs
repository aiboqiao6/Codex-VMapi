import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { verifyNativeAccountGeography } from '../../src/lib/vm/native-account-geography.mjs'
import { getVm } from '../../src/lib/vm/vm-registry.mjs'
import { registerStartupProxyPool } from '../../src/lib/vm/startup-proxy-probe.mjs'

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-geo-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const vm = {
    id: 'vm-01',
    status: 'stopped',
    family: 'codex',
    codex_backend: 'official_native',
    timezone: 'America/Los_Angeles',
    timezone_source: 'proxy_geo',
    locale: 'en_US.UTF-8',
    proxy: { id: 'proxy-a', scheme: 'socks5', host: '127.0.0.1', port: 21000 },
    ...overrides,
  }
  fs.mkdirSync(path.join(root, 'vms'))
  const file = path.join(root, 'vms/vm-01.json')
  fs.writeFileSync(file, JSON.stringify(vm))
  return { root, vm, file }
}
test('native startup delegates to the panel proxy pool instead of a separate geolocation request',async t=>{
  const {root,vm}=fixture(t)
  let calls=0
  t.after(registerStartupProxyPool(root,{
    getProxyByIdWithAuth:id=>{assert.equal(id,vm.proxy.id);return {url:'socks5://127.0.0.1:21000'}},
    detectGeo:async(id,options)=>{calls++;assert.equal(id,vm.proxy.id);assert.deepEqual(options,{force:true});return {ok:true,geo:{timezone:'Asia/Tokyo'}}},
    probeById:()=>assert.fail('native geography must use the panel geo operation'),
  }))
  assert.equal((await verifyNativeAccountGeography(vm,root)).ok,true)
  assert.equal(calls,1);assert.equal(vm.timezone,'Asia/Tokyo')
})

for (const lookup of [
  async () => ({ ok: false, error: 'untrusted proxy URL' }),
  async () => ({ ok: true, geo: {} }),
  async () => {
    throw new Error('private diagnostic')
  },
]) {
  test('failed or incomplete exit lookup never accepts the previous timezone', async (t) => {
    const { root, vm, file } = fixture(t),
      before = fs.readFileSync(file, 'utf8')
    const result = await verifyNativeAccountGeography(vm, root, { lookup })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'native_exit_geo_unverified')
    assert.doesNotMatch(JSON.stringify(result), /untrusted|private diagnostic/)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  })
}

test('successful lookup applies the actual exit timezone before client startup and keeps language', async (t) => {
  const { root, vm } = fixture(t)
  const result = await verifyNativeAccountGeography(vm, root, {
    lookup: async (url) => {
      assert.equal(url, 'socks5h://127.0.0.1:21000')
      return { ok: true, geo: { timezone: 'Asia/Tokyo' } }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(vm.timezone, 'Asia/Tokyo')
  assert.equal(getVm(root, vm.id).timezone, 'Asia/Tokyo')
  assert.equal(getVm(root, vm.id).locale, 'en_US.UTF-8')
})

test('manual timezone remains fixed but cannot skip exit lookup failure', async (t) => {
  const { root, vm } = fixture(t, { timezone_source: 'manual' })
  let checks = 0
  const result = await verifyNativeAccountGeography(vm, root, {
    lookup: async () => {
      checks++
      return { ok: true, geo: { timezone: 'Asia/Tokyo' } }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(checks, 1)
  assert.equal(vm.timezone, 'America/Los_Angeles')
  assert.equal((await verifyNativeAccountGeography(vm, root, { lookup: async () => ({ ok: false }) })).ok, false)
})

test('maintenance is checked before lookup and again after a successful lookup', async (t) => {
  const { root, vm } = fixture(t)
  fs.mkdirSync(path.join(root, '.runtime'))
  const hold = path.join(root, '.runtime/account-network-hold.json')
  fs.writeFileSync(hold, '{"active":true}')
  const blocked = await verifyNativeAccountGeography(vm, root, {
    lookup: () => assert.fail('no networking during hold'),
  })
  assert.equal(blocked.code, 'account_network_hold')
  fs.writeFileSync(hold, '{"active":false}')
  const lateHold = await verifyNativeAccountGeography(vm, root, {
    lookup: async () => {
      fs.writeFileSync(hold, '{"active":true}')
      return { ok: true, geo: { timezone: 'Asia/Tokyo' } }
    },
  })
  assert.equal(lateHold.code, 'account_network_hold')
  assert.equal(getVm(root, vm.id).timezone, 'America/Los_Angeles')
})

test('a binding changed during lookup cannot reuse the previous exit result', async (t) => {
  const { root, vm, file } = fixture(t)
  const result = await verifyNativeAccountGeography(vm, root, {
    lookup: async () => {
      fs.writeFileSync(file, JSON.stringify({ ...vm, proxy: { ...vm.proxy, port: 22000 } }))
      return { ok: true, geo: { timezone: 'Asia/Tokyo' } }
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'native_exit_geo_unverified')
  assert.equal(getVm(root, vm.id).timezone, 'America/Los_Angeles')
})
