import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { createBrowserDisplay, mintDisplayTicket } from '../../src/lib/browser/browser-display.mjs'
import { handleDockerBrowserRoute, inspectBrowserContainer } from '../../src/lib/browser/docker-browser.mjs'

const container = 'a'.repeat(64)
const image = 'sha256:' + 'b'.repeat(64)
const viewer = 'a'.repeat(32)

async function fixture(t, { silent = false, inspectDelay = false, traffic = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-display-test-'))
  const bin = path.join(root, 'bin')
  const events = path.join(root, 'events')
  const inspections = path.join(root, 'inspections')
  const previousPath = process.env.PATH
  fs.mkdirSync(bin)
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(
    path.join(root, '.runtime/host-deployment.json'),
    JSON.stringify({
      schema: 1,
      controller: 'host',
      mode: 'active',
      account_runtime: 'docker',
      namespace: 'display-test',
      account_image: image,
    }),
  )
  const vm = {
    id: 'vm-01',
    owner_user_id: 'tenant-id',
    browser_environment: { schema: 1, image, container_id: container },
  }
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(vm))
  const otherVm = { ...vm, id: 'vm-02', browser_environment: { ...vm.browser_environment, container_id: 'c'.repeat(64) } }
  fs.writeFileSync(path.join(root, 'vms/vm-02.json'), JSON.stringify(otherVm))
  const inspect = {
    Id: container,
    Image: image,
    State: { Running: true },
    Config: {
      Labels: {
        'vm2api.browser': '1',
        'vm2api.deployment': 'display-test',
        'vm2api.account': vm.id,
      },
    },
  }
  const command = [
    '#!' + process.execPath,
    "const fs = require('node:fs')",
    'const events = ' + JSON.stringify(events),
    "if (process.argv[2] === 'inspect') {",
    '  fs.appendFileSync(' + JSON.stringify(inspections) + ", 'inspect\\n')",
    '  const delay = fs.existsSync(' + JSON.stringify(path.join(root, 'delay')) + ') ? 5000 : 0',
    '  const info = ' + JSON.stringify(inspect),
    '  if (process.argv.at(-1) === ' + JSON.stringify(otherVm.browser_environment.container_id) + ') {',
    "    info.Id = process.argv.at(-1); info.Config.Labels['vm2api.account'] = 'vm-02'",
    '  }',
    '  setTimeout(() => console.log(JSON.stringify([info])), delay)',
    "} else if (process.argv[2] === 'exec') {",
    "  fs.appendFileSync(events, 'start\\n')",
    "  process.stdin.on('end', () => fs.appendFileSync(events, 'eof\\n'))",
    '  process.stdin.resume()',
    '  if (!fs.existsSync(' + JSON.stringify(path.join(root, 'silent')) + ")) process.stdout.write('RFB 003.008\\n')",
    ...(traffic ? ['  process.stdin.pipe(process.stdout, { end: false })'] : []),
    '}',
  ].join('\n')
  fs.writeFileSync(path.join(bin, 'docker'), command, { mode: 0o700 })
  if (silent) fs.writeFileSync(path.join(root, 'silent'), '')
  if (inspectDelay) fs.writeFileSync(path.join(root, 'delay'), '')
  process.env.PATH = bin + path.delimiter + previousPath
  const logs = []
  const display = createBrowserDisplay({
    root,
    handshakeTimeoutMs: 1500,
    firstFrameTimeoutMs: 1200,
    heartbeatMs: 400,
    warn: (_, entry) => logs.push(entry.code),
  })
  const server = http.createServer((_, res) => res.end('healthy'))
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => {
    if (!display.handleUpgrade(req, socket, head)) socket.destroy()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
    process.env.PATH = previousPath
    fs.rmSync(root, { recursive: true, force: true })
  })
  function displayPath({ account = vm, identity = viewer, owner = 'user:tenant-id', requestedAt } = {}) {
    const { ticket } = mintDisplayTicket(root, account, owner, identity, requestedAt)
    return '/api/panel/vms/' + account.id + '/browser/display?ticket=' + ticket
  }
  function open({ autoPong, url, ...options } = {}) {
    const ws = new WebSocket(origin.replace('http:', 'ws:') + (url || displayPath(options)), {
      origin,
      ...(autoPong === undefined ? {} : { autoPong }),
    })
    ws.on('error', () => {})
    return ws
  }
  return {
    open,
    root,
    vm,
    otherVm,
    origin,
    displayPath,
    logs,
    events: () => (fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n') : []),
    inspectCount: () => fs.readFileSync(inspections, 'utf8').trim().split('\n').length,
    allowFrame: () => fs.unlinkSync(path.join(root, 'silent')),
    allowInspect: () => fs.unlinkSync(path.join(root, 'delay')),
  }
}

const receive = (ws) => once(ws, 'message').then(([bytes]) => bytes.toString())
const closed = (ws) => new Promise((resolve) => ws.once('close', resolve))
const requestTimeout = { timeout: 5000 }

test('a late pong from one busy viewer keeps both Docker previews connected', requestTimeout, async (t) => {
  const display = await fixture(t, { traffic: true })
  const busy = display.open({ autoPong: false })
  const other = display.open({ account: display.otherVm })
  // On a busy host the first heartbeat can precede the second RFB greeting.
  await Promise.all([receive(busy), receive(other), once(busy, 'ping')])
  await delay(560)
  assert.equal(busy.readyState, WebSocket.OPEN)
  busy.pong()
  const echoes = Promise.all([receive(busy), receive(other)])
  busy.send(Buffer.from('busy'))
  other.send(Buffer.from('other'))
  assert.deepEqual(await echoes, ['busy', 'other'])
  assert.ok(!display.logs.includes('heartbeat_timeout'))
})

test('an immediate upgrade reuses the ticket’s validated container inspection', requestTimeout, async (t) => {
  const display = await fixture(t)
  const url = new URL('/api/panel/vms/' + display.vm.id + '/browser/ticket', display.origin)
  let reply
  await handleDockerBrowserRoute({ method: 'POST' }, { setHeader() {} }, url, {
    root: display.root,
    owner: 'user:tenant-id',
    json(_res, status, body) { reply = { status, body } },
  })
  assert.equal(reply.status, 200)
  const ws = display.open({ url: url.pathname.replace('/ticket', '/display?ticket=' + reply.body.data.ticket) })
  assert.equal(await receive(ws), 'RFB 003.008\n')
  assert.equal(display.inspectCount(), 1)
})

test('a rejected WebSocket handshake does not reserve this account forever', requestTimeout, async (t) => {
  const display = await fixture(t)
  const req = http.get(display.origin + display.displayPath(), {
    headers: {
      Origin: display.origin,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'),
      'Sec-WebSocket-Version': '12',
    },
  })
  const [res] = await once(req, 'response')
  res.resume()
  assert.equal(res.statusCode, 400)
  assert.equal(await receive(display.open()), 'RFB 003.008\n')
})

test(
  'a newer viewer replaces a black preview and closes the old Docker stdin before attaching',
  requestTimeout,
  async (t) => {
    const display = await fixture(t, { silent: true })
    const requestedAt = Date.now()
    const first = display.open({ requestedAt })
    const firstClosed = closed(first)
    await once(first, 'open')
    for (let attempt = 0; attempt < 100 && !display.events().includes('start'); attempt++) await delay(10)
    assert.ok(display.events().includes('start'))
    display.allowFrame()
    assert.equal(await receive(display.open({ identity: 'b'.repeat(32), requestedAt: requestedAt + 1 })), 'RFB 003.008\n')
    await firstClosed
    assert.deepEqual(display.events(), ['start', 'eof', 'start'])
    assert.equal((await fetch(display.origin + '/healthz')).status, 200)
  },
)

test('an older ticket arriving late cannot displace the newer preview', requestTimeout, async (t) => {
  const display = await fixture(t)
  const requestedAt = Date.now()
  const older = display.displayPath({ requestedAt })
  const newer = display.open({ requestedAt: requestedAt + 1 })
  assert.equal(await receive(newer), 'RFB 003.008\n')
  await closed(display.open({ url: older }))
  assert.equal(newer.readyState, WebSocket.OPEN)
  assert.deepEqual(display.events(), ['start'])
})

test('both previews close when their request times are equal, and a later request can reconnect', requestTimeout, async (t) => {
  const display = await fixture(t)
  const requestedAt = Date.now()
  const first = display.open({ requestedAt })
  const firstClosed = closed(first)
  assert.equal(await receive(first), 'RFB 003.008\n')
  await Promise.all([firstClosed, closed(display.open({ requestedAt, identity: 'b'.repeat(32) }))])
  assert.equal(await receive(display.open({ requestedAt: requestedAt + 1 })), 'RFB 003.008\n')
  assert.deepEqual(display.events(), ['start', 'eof', 'start'])
})

test('different Docker accounts can preview at the same time', requestTimeout, async (t) => {
  const display = await fixture(t)
  const requestedAt = Date.now()
  const first = display.open({ requestedAt })
  const other = display.open({ requestedAt, account: display.otherVm })
  assert.deepEqual(await Promise.all([receive(first), receive(other)]), ['RFB 003.008\n', 'RFB 003.008\n'])
  assert.equal(first.readyState, WebSocket.OPEN)
  assert.equal(other.readyState, WebSocket.OPEN)
  assert.deepEqual(display.events(), ['start', 'start'])
})

test('closing a black preview and reopening drains its Docker exec', requestTimeout, async (t) => {
  const display = await fixture(t, { silent: true })
  const requestedAt = Date.now()
  const first = display.open({ requestedAt })
  await once(first, 'open')
  for (let attempt = 0; attempt < 100 && !display.events().includes('start'); attempt++) await delay(10)
  assert.deepEqual(display.events(), ['start'])
  first.terminate()
  display.allowFrame()
  assert.equal(await receive(display.open({ requestedAt: requestedAt + 1 })), 'RFB 003.008\n')
  assert.deepEqual(display.events(), ['start', 'eof', 'start'])
})

test('concurrent browser reads share the Docker inspection and validate each caller', requestTimeout, async (t) => {
  const { root, vm, inspectCount } = await fixture(t)
  const wrong = { ...vm, id: 'vm-other' }
  const [first, second] = await Promise.all([
    inspectBrowserContainer(root, vm),
    inspectBrowserContainer(root, vm),
    assert.rejects(inspectBrowserContainer(root, wrong), /容器身份不符/),
  ])
  assert.equal(first.Id, second.Id)
  assert.equal(inspectCount(), 1)
  await inspectBrowserContainer(root, vm)
  assert.equal(inspectCount(), 2)
})

test('canceling one preview leaves a shared inspection available to another caller', requestTimeout, async (t) => {
  const { root, vm, inspectCount } = await fixture(t)
  const controller = new AbortController()
  const canceled = inspectBrowserContainer(root, vm, { signal: controller.signal })
  const valid = inspectBrowserContainer(root, vm)
  controller.abort()
  await assert.rejects(canceled, { name: 'AbortError' })
  assert.equal((await valid).Id, container)
  assert.equal(inspectCount(), 1)
})

test('no RFB handshake releases a black preview automatically', requestTimeout, async (t) => {
  const display = await fixture(t, { silent: true })
  const black = display.open()
  await closed(black)
  assert.ok(display.logs.includes('rfb_start_timeout'))
  display.allowFrame()
  assert.equal(await receive(display.open({ identity: 'b'.repeat(32) })), 'RFB 003.008\n')
})

test('a dead peer and stalled Docker inspect cannot retain the preview slot', requestTimeout, async (t) => {
  const display = await fixture(t, { inspectDelay: true })
  await closed(display.open())
  assert.ok(display.logs.includes('upgrade_timeout'))
  display.allowInspect()
  const deadPeer = display.open({ autoPong: false })
  const deadClosed = closed(deadPeer)
  assert.equal(await receive(deadPeer), 'RFB 003.008\n')
  await deadClosed
  assert.ok(display.logs.includes('heartbeat_timeout'))
  assert.equal(await receive(display.open({ identity: 'b'.repeat(32) })), 'RFB 003.008\n')
})

test(
  'reopening a running container with a failed control socket does not prepare it again',
  requestTimeout,
  async (t) => {
    const { origin, root } = await fixture(t)
    let reply
    await handleDockerBrowserRoute({ method: 'POST' }, {}, new URL('/api/panel/vms/vm-01/browser/open', origin), {
      root,
      json: (_, status, body) => {
        reply = { status, body }
      },
    })
    assert.equal(reply.status, 503)
    assert.match(reply.body.error.message, /环境管理进程/)
  },
)
