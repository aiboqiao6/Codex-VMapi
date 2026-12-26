import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import {
  YamlProxyCore,
  allocateYamlPorts,
  resolveLocalProxyUrl,
  yamlCoreConfig,
  yamlCoreConfigForRows,
} from '../../src/lib/vm/proxy-yaml-core.mjs'

const batch = 'a'.repeat(32)
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaml-core-test-'))
  const fake = path.join(dir, 'fake-core.mjs')
  fs.writeFileSync(
    fake,
    `import fs from 'node:fs'; import net from 'node:net';
const cfg = JSON.parse(fs.readFileSync(process.argv.at(-1)));
if (process.env.HTTP_PROXY || process.env.ALL_PROXY) process.exit(4);
for (const l of cfg.listeners) {
 const s = net.createServer(c => {
  c.on('error', () => {}); let auth = false;
  c.on('data', () => { c.write(Buffer.from(auth ? [1, 0] : [5, 2])); auth = true; });
 });
 s.on('error', () => process.exit(3)); s.listen(l.port, l.listen);
}`,
  )
  const [port] = await allocateYamlPorts(1)
  const rows = [
    {
      id: 'px-test',
      port,
      username: 'test-user',
      password: 'test-pass',
      native_config: JSON.stringify({
        batch,
        node: { name: 'user name', type: 'vless', server: 'example.com', port: 443, uuid: 'test-uuid' },
      }),
    },
  ]
  const children = []
  const core = new YamlProxyCore({
    dataDir: dir,
    bin: process.execPath,
    startupMs: 1000,
    spawnProcess: (_bin, args, opts) => {
      const child = spawn(process.execPath, [fake, ...args], opts)
      children.push(child)
      return child
    },
  })
  t.after(async () => {
    for (const child of children) child.ref()
    for (const key of [...core.batches.keys()]) core.stop(key)
    await Promise.all(
      children.filter((c) => c.exitCode === null && c.signalCode === null).map((c) => once(c, 'exit').catch(() => {})),
    )
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { core, dir, rows, children }
}

test('generated core config pins listeners to nodes, uses loopback authentication, and cannot inherit uploaded rules', () => {
  const row = {
    id: 'px-1',
    port: 50000,
    username: 'u',
    password: 'p',
    native_config: JSON.stringify({ node: { name: 'DIRECT', type: 'vless', server: 'x', port: 443 } }),
  }
  const cfg = yamlCoreConfig([row])
  assert.equal(cfg.proxies[0].name, 'out-px-1')
  assert.equal(cfg.listeners[0].proxy, 'out-px-1')
  assert.equal(cfg.listeners[0].type, 'mixed')
  assert.equal(cfg.listeners[0].listen, '127.0.0.1')
  assert.deepEqual(cfg.listeners[0].users, [{ username: 'u', password: 'p' }])
  assert.deepEqual(cfg.rules, ['MATCH,REJECT'])
  assert.equal(cfg['external-controller'], '')
})

test('YAML node route mode selects direct egress or local proxy dialer', () => {
  const direct = {
    id: 'px-direct',
    port: 50001,
    username: 'u',
    password: 'p',
    native_config: JSON.stringify({ route_mode: 'direct', node: { name: 'n', type: 'vless', server: 'x', port: 443 } }),
  }
  const relay = {
    id: 'px-relay',
    port: 50002,
    username: 'u',
    password: 'p',
    native_config: JSON.stringify({
      route_mode: 'local_proxy',
      node: { name: 'n', type: 'vless', server: 'x', port: 443 },
    }),
  }
  const config = yamlCoreConfig([direct, relay], { localProxyUrl: 'http://127.0.0.1:51689' })
  assert.equal(config.proxies.find((p) => p.name === 'out-px-direct')['dialer-proxy'], undefined)
  assert.equal(config.proxies.find((p) => p.name === 'out-px-relay')['dialer-proxy'], 'local-relay')
  assert.deepEqual(
    config.proxies.find((p) => p.name === 'local-relay'),
    { name: 'local-relay', type: 'http', server: '127.0.0.1', port: 51689 },
  )
})

test('local relay defaults to the container proxy environment and direct mode does not add it', () => {
  const env = {
    HTTPS_PROXY: 'http://host.docker.internal:7897',
    HTTP_PROXY: 'http://ignored.example:8080',
  }
  assert.equal(resolveLocalProxyUrl(env), 'http://host.docker.internal:7897')
  assert.equal(
    resolveLocalProxyUrl({ ...env, KIN_LOCAL_PROXY_URL: 'socks5://127.0.0.1:7891' }),
    'socks5://127.0.0.1:7891',
  )
  const direct = {
    id: 'px-direct',
    port: 50001,
    username: 'u',
    password: 'p',
    native_config: JSON.stringify({
      route_mode: 'direct',
      node: { name: 'n', type: 'vless', server: 'x', port: 443 },
    }),
  }
  assert.equal(yamlCoreConfig([direct], { localProxyUrl: env.HTTPS_PROXY }).proxies.length, 1)
})

test('local relay hostnames are resolved before Mihomo receives the config', async () => {
  const row = {
    id: 'px-relay',
    port: 50002,
    username: 'u',
    password: 'p',
    native_config: JSON.stringify({
      route_mode: 'local_proxy',
      node: { name: 'n', type: 'vless', server: 'x', port: 443 },
    }),
  }
  let lookedUp
  const config = await yamlCoreConfigForRows([row], {
    localProxyUrl: 'http://host.docker.internal:7897',
    resolveHost: async (host, options) => {
      lookedUp = { host, options }
      return { address: '172.20.0.1', family: 4 }
    },
  })
  assert.deepEqual(lookedUp, { host: 'host.docker.internal', options: { family: 4 } })
  assert.equal(config.proxies.find((proxy) => proxy.name === 'local-relay').server, '172.20.0.1')
})

test('unresolvable local relay names fail closed before spawning a core', async () => {
  const row = {
    id: 'px-relay',
    port: 50002,
    username: 'u',
    password: 'p',
    native_config: JSON.stringify({
      route_mode: 'local_proxy',
      node: { name: 'n', type: 'vless', server: 'x', port: 443 },
    }),
  }
  await assert.rejects(
    () =>
      yamlCoreConfigForRows([row], {
        localProxyUrl: 'http://missing.local:7897',
        resolveHost: async () => {
          throw new Error('dns')
        },
      }),
    { code: 'local_proxy_dns_failed' },
  )
})

test('core batch ensure is concurrent-safe and does not restart a live core; config is private', async (t) => {
  const { core, dir, rows, children } = await fixture(t)
  const results = await Promise.all([core.ensure(batch, rows), core.ensure(batch, rows)])
  assert.ok(results.every((r) => r.ok))
  assert.equal(children.length, 1)
  assert.equal((await core.ensure(batch, rows)).reused, true)
  assert.equal(children.length, 1)
  assert.equal(fs.statSync(path.join(dir, 'yaml-proxies', batch, 'config.json')).mode & 0o777, 0o600)
})

test('missing core or invalid batch fails closed without spawning', async (t) => {
  const { core, rows, children } = await fixture(t)
  core.bin = '/missing/mihomo'
  await assert.rejects(() => core.ensure(batch, rows), { code: 'proxy_core_missing' })
  await assert.rejects(() => core.ensure('../escape', rows), { code: 'invalid_proxy_batch' })
  assert.equal(children.length, 0)
})

test('starting a second batch does not signal or change a live batch', async (t) => {
  const { core, rows, children } = await fixture(t)
  assert.equal((await core.ensure(batch, rows)).ok, true)
  const [port] = await allocateYamlPorts(1)
  const other = 'b'.repeat(32)
  assert.equal((await core.ensure(other, [{ ...rows[0], id: 'px-other', port }])).ok, true)
  assert.equal(children.length, 2)
  assert.equal(children[0].killed, false)
  assert.equal((await core.ensure(batch, rows)).reused, true)
})

test('restart waits for the old core listeners to exit before starting the replacement', async (t) => {
  const { core, rows, children } = await fixture(t)
  assert.equal((await core.ensure(batch, rows)).ok, true)
  const previous = children[0]
  assert.equal((await core.restart(batch, rows)).ok, true)
  assert.equal(children.length, 2)
  assert.ok(previous.exitCode !== null || previous.signalCode !== null)
  assert.equal((await core.ensure(batch, rows)).reused, true)
})

test('occupied adapter ports fail closed without using or signalling the existing listener', async (t) => {
  const { core, rows, children } = await fixture(t)
  const listener = net.createServer((socket) => socket.end())
  await new Promise((resolve) => listener.listen(rows[0].port, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => listener.close(resolve)))
  assert.equal((await core.ensure(batch, rows)).error, 'proxy_core_port_in_use')
  assert.equal(children.length, 0)
  assert.equal(listener.listening, true)
})

test('a crashed core recovers independently; stopping a batch cancels recovery', async (t) => {
  const { core, rows, children } = await fixture(t)
  core.retryMs = 15
  await core.ensure(batch, rows)
  children[0].ref()
  const exited = once(children[0], 'exit')
  children[0].kill('SIGTERM')
  await exited
  for (let n = 0; n < 40 && children.length < 2; n++) await delay(20)
  assert.equal(children.length, 2)
  core.stop(batch)
  await delay(100)
  assert.equal(core.batches.size, 0)
  assert.equal(children.length, 2)
})
