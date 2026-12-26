import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createApiGateway, lanAddresses } from '../../scripts/host/lan-api.mjs'

test('selects the private IPv4 address and subnet of the current default interface', () => {
  const entry = (address, cidr) => ({ address, cidr, family: 'IPv4', internal: false })
  const interfaces = {
    en0: [entry('192.168.1.45', '192.168.1.45/24'), entry('203.0.113.5', '203.0.113.5/24')],
    en5: [entry('10.20.0.7', '10.20.0.7/16')],
    utun0: [entry('100.64.0.2', '100.64.0.2/32')],
  }
  assert.deepEqual(lanAddresses(interfaces, 'en0'), [{ address: '192.168.1.45', prefix: 24 }])
  assert.deepEqual(lanAddresses(interfaces, 'en5'), [{ address: '10.20.0.7', prefix: 16 }])
  assert.deepEqual(lanAddresses(interfaces, 'utun0'), [])
  assert.deepEqual(lanAddresses(interfaces, 'missing'), [])
})

test('forwards API requests with credentials and blocks the console and admin paths', async (t) => {
  const calls = []
  const upstream = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization])
    res.writeHead(401)
    res.end()
  }).listen(0, '127.0.0.1')
  t.after(() => upstream.close())
  await once(upstream, 'listening')

  const gate = createApiGateway({ upstreamPort: upstream.address().port }).listen(0, '127.0.0.1')
  t.after(() => gate.close())
  await once(gate, 'listening')
  const url = 'http://127.0.0.1:' + gate.address().port
  for (const path of ['/console', '/api/panel/me', '/admin/models/refresh', '/v1/meta', '/health']) {
    assert.equal((await fetch(url + path)).status, 404)
  }
  assert.equal(
    (
      await fetch(url + '/v1/models', {
        headers: { authorization: 'Bearer fixture' },
      })
    ).status,
    401,
  )
  assert.deepEqual(calls, [['GET', '/v1/models', 'Bearer fixture']])
})
