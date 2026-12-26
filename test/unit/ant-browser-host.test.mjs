import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  authorizeGateway,
  createAntClient,
  BrowserProxyTunnels,
  readBrowserSnapshot,
} from '../../src/lib/browser/ant-host.mjs'

test('live gateway authorization never forwards token to Ant or accepts failed sessions', async () => {
  let request
  const result = await authorizeGateway('panel-token', 'http://127.0.0.1:8789', async (...args) => {
    request = args
    return Response.json({ ok: true, data: { role: 'admin' } })
  })
  assert.equal(result.role, 'admin')
  assert.equal(request[0], 'http://127.0.0.1:8789/api/panel/me')
  assert.equal(request[1].headers.Authorization, 'Bearer panel-token')
  for (const status of [401, 403, 500])
    await assert.rejects(
      authorizeGateway('t', 'http://localhost', async () => new Response('', { status })),
      { status: status === 500 ? 503 : 401 },
    )
  await assert.rejects(
    authorizeGateway('t', 'http://localhost', async () => {
      throw new Error('offline')
    }),
    { status: 503 },
  )
  await assert.rejects(
    authorizeGateway('t', 'http://localhost', async () => Response.json({ ok: false })),
    { status: 401 },
  )
})

test('Ant client uses configured local API key; masks upstream secrets and malformed configuration', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ant-client-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const configFile = path.join(dir, 'ant.yaml')
  fs.writeFileSync(
    configFile,
    'launch_server:\n  port: 19876\n  auth:\n    api_key: private-ant-key\n    header: X-Ant-Api-Key\n',
  )
  let request
  const client = createAntClient({
    configFile,
    fetcher: async (...args) => {
      request = args
      return Response.json({ ok: true })
    },
  })
  await client('/api/profiles', 'POST', { profile: {} })
  assert.equal(request[0], 'http://127.0.0.1:19876/api/profiles')
  assert.equal(request[1].headers['X-Ant-Api-Key'], 'private-ant-key')
  assert.equal(request[1].body, JSON.stringify({ profile: {} }))
  const failed = createAntClient({
    configFile,
    fetcher: async () => Response.json({ ok: false, error: 'secret-password' }, { status: 400 }),
  })
  await assert.rejects(failed('/api/health'), (e) => e.status === 400 && !e.message.includes('secret-password'))
  await assert.rejects(
    createAntClient({
      configFile,
      fetcher: async () => {
        throw new Error()
      },
    })('/api/health'),
    { status: 503 },
  )
  fs.writeFileSync(configFile, 'launch_server:\n  port: invalid')
  await assert.rejects(client('/api/health'), { status: 503 })
  await assert.rejects(createAntClient({ configFile: path.join(dir, 'missing') })('/api/health'), { status: 503 })
})

test('snapshot excludes account credentials and blocks invalid maintenance markers', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ant-snapshot-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.writeFileSync(
    path.join(root, 'vms/vm-01.json'),
    JSON.stringify({
      id: 'vm-01',
      timezone: 'UTC',
      access_token: 'never-read',
      proxy: { id: 'px', url: 'socks5://127.0.0.1:1', password: 'never-copy' },
    }),
  )
  const run = () =>
    JSON.parse(execFileSync('python3', ['scripts/host/browser-snapshot.py', 'vm-01', root], { encoding: 'utf8' }))
  let data = run()
  assert.equal(data.network_allowed, true)
  assert.ok(!JSON.stringify(data).includes('never-'))
  fs.writeFileSync(path.join(root, '.runtime/account-network-hold.json'), 'invalid')
  assert.equal(run().network_allowed, false)
  fs.writeFileSync(
    path.join(root, '.runtime/account-network-hold.json'),
    JSON.stringify({ active: true, test_accounts: ['vm-02'] }),
  )
  assert.equal(run().network_allowed, false)
  fs.writeFileSync(
    path.join(root, '.runtime/account-network-hold.json'),
    JSON.stringify({ active: true, test_accounts: ['vm-01'] }),
  )
  assert.equal(run().network_allowed, true)
})

test('proxy bridge refuses occupied ports and invalid targets; close kills only owned children', async (t) => {
  const tunnels = new BrowserProxyTunnels('/unused')
  await assert.rejects(tunnels.ensure({ url: 'file:///tmp/file' }, 'vm-01'), { status: 409 })
  await assert.rejects(tunnels.ensure({ url: 'invalid' }, 'vm-01'), { status: 409 })
  const proxy = { id: 'test', url: 'socks5://127.0.0.1:19333' }
  const port = 25000 + (parseInt(createHash('sha256').update(proxy.url).digest('hex').slice(0, 8), 16) % 20000)
  const server = net.createServer((s) => s.end())
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  t.after(() => server.close())
  await assert.rejects(tunnels.ensure(proxy, 'vm-01'), { status: 409 })
  let killed = 0
  tunnels.entries.set('owned', {
    child: {
      kill() {
        killed++
      },
    },
  })
  tunnels.close()
  assert.equal(killed, 1)
  assert.throws(() => readBrowserSnapshot('', '../bad'), { status: 400 })
})
