import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAntBridgeHandler } from '../../src/lib/browser/ant-http.mjs'

test('bridge validates origin, bearer, admin role, route, method and JSON before mutation', async (t) => {
  const calls = [],
    service = Object.fromEntries(
      ['status', 'export', 'sync', 'start', 'stop'].map((k) => [
        k,
        async (id) => {
          calls.push([k, id])
          return { operation: k }
        },
      ]),
    )
  let role = 'admin',
    auth = 0
  const handler = createAntBridgeHandler({
    service,
    origins: ['http://127.0.0.1:8789'],
    authorize: async (token) => {
      auth++
      assert.equal(token, 'test')
      return { role }
    },
  })
  const server = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const send = (suffix = '', options = {}) =>
    fetch(base + '/api/ant/vms/vm-01' + suffix, {
      headers: { Authorization: 'Bearer test', Origin: 'http://127.0.0.1:8789' },
      ...options,
    })
  assert.equal((await send()).status, 200)
  assert.deepEqual(calls, [['status', 'vm-01']])
  assert.equal(
    (await send('/start', { method: 'POST', headers: { Origin: 'http://evil.test', Authorization: 'Bearer test' } }))
      .status,
    403,
  )
  assert.equal(auth, 1)
  assert.equal((await send('/start', { method: 'POST', headers: { Origin: 'http://127.0.0.1:8789' } })).status, 401)
  role = 'user'
  assert.equal((await send('/start', { method: 'POST' })).status, 403)
  role = 'admin'
  assert.equal((await send('/start')).status, 405)
  assert.equal((await send('/start', { method: 'POST', body: 'invalid' })).status, 400)
  assert.equal((await send('/start', { method: 'POST', body: JSON.stringify({ profileId: 'unrelated' }) })).status, 400)
  assert.equal((await send('/start', { method: 'POST', body: '{}' })).status, 200)
  assert.deepEqual(calls.at(-1), ['start', 'vm-01'])
  assert.equal((await send('/export', { method: 'POST', body: '{}' })).headers.get('cache-control'), 'no-store')
  assert.equal((await send('/unknown')).status, 404)
  const preflight = await send('/start', { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8789')
})

test('bridge masks upstream errors and does not leak proxy credentials', async (t) => {
  const server = http.createServer(
    createAntBridgeHandler({
      origins: [],
      authorize: async () => ({ role: 'admin' }),
      service: {
        status: async () => {
          throw new Error('socks5://secret:password@proxy')
        },
      },
    }),
  )
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/ant/vms/vm-01', {
    headers: { Authorization: 'Bearer test' },
  })
  assert.equal(res.status, 502)
  assert.ok(!(await res.text()).includes('password'))
})
