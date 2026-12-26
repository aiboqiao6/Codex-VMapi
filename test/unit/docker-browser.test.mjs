import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { browserSelection, randomHardwareDraft, assertBrowserContainer, browserCatalog } from '../../src/lib/browser/docker-browser.mjs'

test('random draft identities are unique and MACs are local unicast', () => {
  const a = randomHardwareDraft(), b = randomHardwareDraft()
  assert.notEqual(a.identity.machine_id, b.identity.machine_id)
  assert.notEqual(a.identity.product_uuid, b.identity.product_uuid)
  assert.match(a.identity.machine_id, /^[a-f0-9]{32}$/)
  assert.equal(parseInt(a.identity.mac.slice(0, 2), 16) & 3, 2)
  assert.equal(a.resources.memory, '2g')
})
test('kernel selection accepts only installed exact architecture and immutable image', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-catalog-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.runtime'))
  const image = 'sha256:' + 'a'.repeat(64)
  fs.writeFileSync(path.join(root, '.runtime/browser-images.json'), JSON.stringify({ schema: 1, images: [
    { id: 'chromium-156', name: 'Chromium', version: '156', arch: process.arch, network_policy: 2, image, binary: '/opt/browser/standard/chrome' },
    { id: 'wrong-arch', name: 'Other', version: '1', arch: 'wrong', image, binary: '/opt/browser/other/chrome' },
  ] }))
  assert.equal(browserCatalog(root).length, 1)
  assert.equal(browserSelection(root, { kernel: 'chromium-156' }).image, image)
  assert.throws(() => browserSelection(root, { kernel: 'wrong-arch' }), /内核/)
  assert.throws(() => browserSelection(root, { kernel: '../../x' }), /内核/)
})
test('browser commands reject legacy containers and mismatched IDs before mutation', () => {
  const vm = { id: 'vm-99', browser_environment: { schema: 1, image: 'sha256:abc', container_id: 'abc' } }
  const info = { Id: 'abc', Image: 'sha256:abc', Config: { Labels: {
    'vm2api.deployment': 'vm2api-dev', 'vm2api.account': 'vm-99', 'vm2api.browser': '1',
  } }, State: { Running: true } }
  assert.doesNotThrow(() => assertBrowserContainer(vm, info, 'vm2api-dev'))
  assert.throws(() => assertBrowserContainer({ ...vm, browser_environment: null }, info, 'vm2api-dev'))
  assert.throws(() => assertBrowserContainer(vm, { ...info, Id: 'other' }, 'vm2api-dev'))
  assert.throws(() => assertBrowserContainer(vm, { ...info, Config: { Labels: {} } }, 'vm2api-dev'))
})

test('display tickets are one-use, bound to account, and require matching Origin', async () => {
  const { mintDisplayTicket, takeDisplayTicket, validDisplayOrigin } = await import('../../src/lib/browser/browser-display.mjs')
  const vm = { id: 'vm-01', owner_user_id: 'tenant-a', browser_environment: { container_id: 'id' } }
  const grant = mintDisplayTicket('/test', vm, 'tenant-a')
  assert.ok(takeDisplayTicket(grant.ticket, '/test', 'vm-01'))
  assert.equal(takeDisplayTicket(grant.ticket, '/test', 'vm-01'), null)
  const wrong = mintDisplayTicket('/test', vm, 'tenant-a')
  assert.equal(takeDisplayTicket(wrong.ticket, '/test', 'vm-02'), null)
  assert.equal(validDisplayOrigin({ headers: { origin: 'http://localhost:8789', host: 'localhost:8789' } }), true)
  assert.equal(validDisplayOrigin({ headers: { origin: 'http://evil.test', host: 'localhost:8789' } }), false)
  assert.equal(validDisplayOrigin({ headers: { host: 'localhost:8789' } }), false)
})
test('tenant browser operations are allowed and supervisor operations remain denied', async () => {
  const { authorizePanelRoute } = await import('../../src/lib/admin/panel-acl.mjs')
  for (const action of ['prepare', 'open', 'close', 'ticket']) {
    assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/browser/' + action, 'user').ok, true)
    assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/browser/' + action, 'super').ok, false)
  }
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/browser/status', 'user').ok, true)
})
test('browser readiness starts the environment without inference health probes', async () => {
  const { startSlotReady } = await import('../../src/lib/vm/slot-runtime.mjs')
  const vm = { id: 'vm-01', family: 'codex', browser_environment: { schema: 1 } }
  let probes = 0
  const result = await startSlotReady(vm, '/unused', { ops: {
    startSlot: async () => ({ ok: true, runtime: { type: 'docker' } }),
    writeCodexKernelConfig: () => { probes++; throw new Error('unexpected configuration probe') },
    ensureCodexKernel: () => { probes++; throw new Error('unexpected inference probe') },
  } })
  assert.equal(result.ok, true)
  assert.equal(probes, 0)
})

test('browser HTTP and CONNECT use configured authenticated upstream and fail closed', async t => {
  const http = await import('node:http')
  const { createBrowserProxy } = await import('../../src/lib/browser/browser-proxy.mjs')
  const tunnels = []
  const upstream = http.createServer()
  upstream.on('connect', (req, socket) => {
    tunnels.push({ host: req.url, authorization: req.headers['proxy-authorization'] })
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nproxied'))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const proxy = createBrowserProxy('http://user:pass@127.0.0.1:' + upstream.address().port)
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => { proxy.closeAllConnections(); proxy.close(); upstream.closeAllConnections(); upstream.close() })
  const request = () => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: proxy.address().port, path: 'http://destination.invalid/path', timeout: 3000 }, res => {
      let body = ''; res.on('data', chunk => { body += chunk }); res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')))
  })
  const reply = await request()
  assert.equal(reply.status, 200)
  assert.equal(reply.body, 'proxied')
  assert.equal(tunnels[0].host, 'destination.invalid:80')
  assert.equal(tunnels[0].authorization, 'Basic ' + Buffer.from('user:pass').toString('base64'))
  await new Promise(resolve => upstream.close(resolve))
  assert.equal((await request()).status, 502)
})

test('legacy migration recognises only stopped owned native Codex containers', async () => {
  const { assertStoppedLegacyBrowserSource } = await import('../../src/lib/browser/docker-browser.mjs')
  const id = 'a'.repeat(64)
  const vm = { id: 'vm-01', codex_backend: 'official_native', status: 'stopped', runtime: { container_id: id } }
  const info = { Id: id, State: { Status: 'exited', Running: false }, Config: { Labels: {
    'vm2api.deployment': 'host', 'vm2api.account': vm.id, 'vm2api.native.role': 'codex-account-v1',
  } } }
  assert.doesNotThrow(() => assertStoppedLegacyBrowserSource(vm, info, 'host'))
  assert.throws(() => assertStoppedLegacyBrowserSource(vm, info, 'elsewhere'))
  assert.throws(() => assertStoppedLegacyBrowserSource(vm, { ...info, State: { Running: true, Status: 'running' } }, 'host'))
  assert.throws(() => assertStoppedLegacyBrowserSource({ ...vm, status: 'running' }, info, 'host'))
  assert.throws(() => assertStoppedLegacyBrowserSource(vm, { ...info, Id: 'b'.repeat(64) }, 'host'))
})
