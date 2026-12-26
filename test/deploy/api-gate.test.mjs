import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { createApiGateway, apiRouteAllowed } from '../../scripts/macos/api-gate.mjs'

test('only canonical /v1 paths can reach the tunnel upstream', () => {
  for (const p of ['/v1/models', '/v1/responses?stream=true', '/v1/messages', '/v1/chat/completions'])
    assert.equal(apiRouteAllowed(p), true, p)
  for (const p of [
    '/',
    '/console',
    '/api/panel/proxies',
    '/admin',
    '/health',
    '/v1/../console',
    '/v1/%2e%2e/api/panel',
    '/v1/%252e%252e/console',
    '/v1%2f..%2fconsole',
    'http://localhost/v1/models',
    '/v1/\\..\\console',
  ])
    assert.equal(apiRouteAllowed(p), false, p)
})

async function setup(t, handler) {
  const upstream = http.createServer(handler)
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const logs = []
  const gate = createApiGateway({
    upstreamPort: upstream.address().port,
    healthToken: 'synthetic-health-token',
    logger: (x) => logs.push(x),
  })
  gate.listen(0, '127.0.0.1')
  await once(gate, 'listening')
  const sockets = new Set()
  for (const server of [gate, upstream])
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    gate.closeAllConnections()
    upstream.closeAllConnections()
    await Promise.all([new Promise((r) => gate.close(r)), new Promise((r) => upstream.close(r))])
  })
  return { upstream, gate, url: `http://127.0.0.1:${gate.address().port}`, logs }
}

test('panel and management routes are blocked before any upstream request', async (t) => {
  let calls = 0
  const { url } = await setup(t, (_req, res) => {
    calls++
    res.end('private panel')
  })
  for (const p of ['/console', '/api/panel/vms', '/admin', '/health']) assert.equal((await fetch(url + p)).status, 404)
  assert.equal(calls, 0)
})

test('API bodies, authentication and streaming pass through without logging secrets', async (t) => {
  const { url, logs } = await setup(t, (req, res) => {
    assert.equal(req.url, '/v1/responses?stream=true')
    assert.equal(req.headers.authorization, 'Bearer synthetic-secret')
    assert.equal(req.headers['x-forwarded-proto'], 'https')
    let body = ''
    req.on('data', (x) => (body += x))
    req.on('end', () => {
      assert.equal(body, 'synthetic body')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n')
      setTimeout(() => res.end('data: final\n\n'), 25)
    })
  })
  const r = await fetch(url + '/v1/responses?stream=true', {
    method: 'POST',
    headers: { Authorization: 'Bearer synthetic-secret' },
    body: 'synthetic body',
  })
  assert.equal(r.status, 200)
  assert.equal(await r.text(), 'data: first\n\ndata: final\n\n')
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-secret|synthetic body|stream=true/)
})

test('private listener probe requires its private header and checks only backend health', async (t) => {
  const { url } = await setup(t, (req, res) => {
    assert.equal(req.url, '/health')
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ status: 'ok', service: 'vm2api' }))
  })
  assert.equal((await fetch(url + '/_tunnel_health')).status, 404)
  const r = await fetch(url + '/_tunnel_health', { headers: { 'x-vm2api-tunnel-health': 'synthetic-health-token' } })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).upstream, true)
})

test('unauthenticated API response remains denied by the original gateway', async (t) => {
  const { url } = await setup(t, (_req, res) => {
    res.writeHead(401)
    res.end('unauthorized')
  })
  assert.equal((await fetch(url + '/v1/models')).status, 401)
})

test('WebSocket API upgrades retain authentication and bidirectional bytes', async (t) => {
  const { url, upstream } = await setup(t, (_req, res) => {
    res.writeHead(400)
    res.end()
  })
  upstream.on('upgrade', (req, socket) => {
    assert.equal(req.headers.authorization, 'Bearer synthetic-ws')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    socket.on('data', (data) => socket.write(data))
  })
  const socket = net.connect(Number(new URL(url).port), '127.0.0.1')
  await once(socket, 'connect')
  const first = once(socket, 'data')
  socket.write(
    'GET /v1/responses HTTP/1.1\r\nHost: local.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer synthetic-ws\r\n\r\n',
  )
  assert.match(String((await first)[0]), /101 Switching Protocols/)
  const echo = once(socket, 'data')
  socket.write('synthetic-duplex')
  assert.equal(String((await echo)[0]), 'synthetic-duplex')
  socket.destroy()
})

test('encoded panel traversal is rejected and bad upstream connections fail as 502', async (t) => {
  let calls = 0
  const { url, upstream } = await setup(t, (_req, res) => {
    calls++
    res.end('private')
  })
  for (const path of ['/v1/%2e%2e/console', '/v1/%252e%252e/api/panel']) {
    const code = await new Promise((resolve, reject) => {
      http
        .get(url + path, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
        .on('error', reject)
    })
    assert.equal(code, 404)
  }
  assert.equal(calls, 0)
  await new Promise((resolve) => upstream.close(resolve))
  assert.equal((await fetch(url + '/v1/models')).status, 502)
})
