import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAntProfile, AntBrowserService } from '../../src/lib/browser/ant-browser.mjs'

const snapshot = (id = 'vm-01') => ({
  vm: { id, name: 'Docker account', timezone: 'America/Los_Angeles', codex_backend: 'official_native' },
  identity: { machine_id: 'a'.repeat(32), logical_cpus: '8', ram_gb: '16', cpu_brand: 'Example CPU' },
  resources: { memory: '1g' },
  proxy: { id: 'px-one', url: 'socks5://user:pass@127.0.0.1:18001' },
  network_allowed: true,
})
const request = { gateway: 'vm2api-dev', proxyUrl: 'socks5://user:pass@127.0.0.1:28001' }

test('Ant profile maps supported hardware, stable identity and isolated directories without credentials', () => {
  const data = snapshot(),
    a = buildAntProfile(data, request),
    b = buildAntProfile(data, request)
  assert.deepEqual(a, b)
  assert.ok(a.profile.fingerprintArgs.includes('--fingerprint-hardware-concurrency=8'))
  assert.ok(a.profile.fingerprintArgs.includes('--fingerprint-platform=linux'))
  assert.ok(a.profile.fingerprintArgs.includes('--timezone=America/Los_Angeles'))
  assert.equal(a.profile.proxyConfig, request.proxyUrl)
  assert.equal(a.autoLaunch, false)
  assert.ok(!JSON.stringify(a).includes('Example CPU'))
  assert.ok(!a.profile.fingerprintArgs.some((arg) => arg.startsWith('--fingerprint-device-memory')))
  assert.notEqual(buildAntProfile(snapshot('vm-02'), request).profile.userDataDir, a.profile.userDataDir)
  data.access_token = 'never-export'
  assert.ok(!JSON.stringify(buildAntProfile(data, request)).includes('never-export'))
})

test('invalid hardware, identity, timezone, remote accounts and missing proxy fail closed', () => {
  for (const change of [
    (d) => {
      d.vm.id = '../x'
    },
    (d) => {
      d.identity.machine_id = ''
    },
    (d) => {
      d.identity.logical_cpus = 'NaN'
    },
    (d) => {
      d.vm.timezone = 'bad/zone'
    },
    (d) => {
      d.vm.node_id = 'remote'
    },
    (d) => {
      d.proxy = null
    },
  ]) {
    const data = snapshot()
    change(data)
    assert.throws(() => buildAntProfile(data, request))
  }
  assert.throws(() => buildAntProfile(snapshot(), { ...request, proxyUrl: '' }))
})

function fixture(options = {}) {
  const profiles = [],
    calls = [],
    data = snapshot()
  let next = 0
  const ant = async (route, method = 'GET', body) => {
    calls.push({ route, method, body })
    if (route === '/api/health') return { ok: true }
    if (route === '/api/profiles' && method === 'GET') return { ok: true, items: profiles }
    if (route === '/api/profiles' && method === 'POST') {
      const profile = { ...body.profile, profileId: 'p-' + ++next, running: false }
      profiles.push(profile)
      return { ok: true, profile }
    }
    if (route === '/api/launch') return { ok: true, debugReady: true }
    const p = profiles.find((p) => route.includes(p.profileId))
    if (method === 'PUT') {
      Object.assign(p, body.profile)
      return { ok: true, profile: p }
    }
    if (route.endsWith('/stop')) {
      p.running = false
      return { ok: true }
    }
    throw new Error('Unexpected request ' + route)
  }
  const service = new AntBrowserService({
    gateway: 'vm2api-dev',
    snapshot: async () => data,
    ant,
    tunnel: async () => request.proxyUrl,
    ...options,
  })
  return { service, profiles, calls, data }
}

test('parallel sync is idempotent; status never starts a browser or creates a tunnel', async () => {
  let tunnels = 0
  const f = fixture({
    tunnel: async () => {
      tunnels++
      return request.proxyUrl
    },
  })
  await f.service.status('vm-01')
  assert.equal(tunnels, 0)
  await Promise.all([f.service.sync('vm-01'), f.service.sync('vm-01')])
  assert.equal(f.profiles.length, 1)
  assert.equal(f.calls.filter((c) => c.route === '/api/launch').length, 0)
  assert.equal((await f.service.status('vm-01')).profile.profileId, 'p-1')
})

test('sync preserves browser storage and user core; running browsers cannot be silently reconfigured', async () => {
  const f = fixture()
  await f.service.sync('vm-01')
  f.profiles[0].coreId = 'custom-core'
  f.profiles[0].groupId = 'custom-group'
  await f.service.sync('vm-01')
  assert.equal(f.profiles[0].coreId, 'custom-core')
  assert.equal(f.profiles[0].groupId, 'custom-group')
  f.profiles[0].running = true
  await assert.rejects(f.service.sync('vm-01'), { status: 409 })
})

test('launch requires explicit call, current proxy and no network hold; stop targets only bound profile', async () => {
  const f = fixture()
  await f.service.sync('vm-01')
  f.data.network_allowed = false
  await assert.rejects(f.service.start('vm-01'), { status: 503 })
  assert.equal(f.calls.filter((c) => c.route === '/api/launch').length, 0)
  f.data.network_allowed = true
  await f.service.start('vm-01')
  assert.equal(f.calls.at(-1).body.profileId, 'p-1')
  await f.service.stop('vm-01')
  assert.equal(f.calls.at(-1).route, '/api/profiles/p-1/stop')
})

test('duplicate ownership is rejected instead of selecting an arbitrary profile', async () => {
  const f = fixture()
  await f.service.sync('vm-01')
  f.profiles.push({ ...f.profiles[0], profileId: 'duplicate' })
  await assert.rejects(f.service.start('vm-01'), { status: 409 })
})

test('export produces an actual Ant create request without launching', async () => {
  const f = fixture(),
    doc = await f.service.export('vm-01')
  assert.ok(doc.payload.profile)
  assert.equal(doc.payload.autoLaunch, false)
  assert.equal(f.calls.length, 0)
})
