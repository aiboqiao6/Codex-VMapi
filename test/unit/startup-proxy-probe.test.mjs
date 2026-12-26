import test from 'node:test'
import assert from 'node:assert/strict'
import { registerStartupProxyPool, probeStartupProxy } from '../../src/lib/vm/startup-proxy-probe.mjs'

function fixture(t, overrides = {}) {
  const root = '/isolated/' + Math.random(),
    calls = []
  const pool = {
    getProxyByIdWithAuth: () => ({ url: 'socks5://dummy:test@127.0.0.1:1080' }),
    detectGeo: async (...args) => {
      calls.push(['geo', ...args])
      return { ok: true, geo: { timezone: 'Asia/Tokyo' } }
    },
    probeById: async (...args) => {
      calls.push(['probe', ...args])
      return { ok: true, probe: { ok: true } }
    },
    ...overrides,
  }
  t.after(registerStartupProxyPool(root, pool))
  return { root, pool, calls, url: 'socks5h://dummy:test@127.0.0.1:1080' }
}
test('startup uses the exact panel geolocation operation with a fresh request', async (t) => {
  const f = fixture(t)
  const result = await probeStartupProxy(f.root, 'px-selected', f.url)
  assert.equal(result.ok, true)
  assert.deepEqual(f.calls, [['geo', 'px-selected', { force: true }]])
})
test('browser startup uses the exact panel connectivity operation', async (t) => {
  const f = fixture(t)
  assert.equal((await probeStartupProxy(f.root, 'px-selected', f.url, { kind: 'transport' })).ok, true)
  assert.deepEqual(f.calls, [['probe', 'px-selected']])
})
test('a panel probe failure cannot become a startup success just because the row exists', async (t) => {
  const f = fixture(t, { probeById: async () => ({ ok: true, probe: { ok: false, error: 'proxy_offline' } }) })
  assert.deepEqual(await probeStartupProxy(f.root, 'px-selected', f.url, { kind: 'transport' }), {
    ok: false,
    error: 'proxy_offline',
  })
})
test('missing registry and changed bindings cannot trigger a different or direct probe', async (t) => {
  assert.equal((await probeStartupProxy('/missing', 'px', 'socks5://127.0.0.1:1080')).error, 'proxy_pool_unavailable')
  const f = fixture(t)
  assert.equal((await probeStartupProxy(f.root, 'px', f.url.replace('1080', '1081'))).error, 'proxy_binding_changed')
  assert.deepEqual(f.calls, [])
})
test('a binding changed while the panel probe is running invalidates that result', async (t) => {
  let url = 'socks5://dummy:test@127.0.0.1:1080'
  const f = fixture(t, {
    getProxyByIdWithAuth: () => ({ url }),
    detectGeo: async () => {
      url = url.replace('1080', '1081')
      return { ok: true, geo: { timezone: 'Asia/Tokyo' } }
    },
  })
  assert.equal((await probeStartupProxy(f.root, 'px', f.url)).error, 'proxy_binding_changed')
})
