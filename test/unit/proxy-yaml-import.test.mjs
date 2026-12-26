import test from 'node:test'
import assert from 'node:assert/strict'
import { ProxyPool } from '../../src/lib/vm/proxy-pool.mjs'
import { createDatabase } from '../../src/lib/db/database.mjs'

const yaml = `proxies:
  - name: LA Reality
    type: vless
    server: reality.example.com
    port: 443
    uuid: 11111111-1111-4111-8111-111111111111
    tls: true
    flow: xtls-rprx-vision
    servername: www.cloudflare.com
    reality-opts:
      public-key: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
      short-id: abcd1234
  - {name: Remote SOCKS, type: socks5, server: socks.example.com, port: 1080, username: alice, password: secret}
rules: [MATCH,DIRECT]
mixed-port: 7890
`

test('line importer refuses YAML atomically instead of creating mixed-port or port hosts', (t) => {
  const { pool } = makePool(t)
  assert.throws(() => pool.importLines(yaml), { code: 'proxy_yaml_requires_import' })
  assert.equal(pool.state.proxies.length, 0)
})

test('single-node snippets and Markdown-fenced configurations import as YAML', async (t) => {
  const { pool } = makePool(t)
  const result = await pool.importYaml('```yaml\nname: snippet\ntype: socks5\nserver: example.invalid\nport: 1080\n```')
  assert.equal(result.added, 1)
  assert.equal(result.items[0].label, 'snippet')
})

function makePool(t, opts = {}) {
  const db = createDatabase({ dbPath: ':memory:' })
  const calls = []
  const stops = []
  const pool = new ProxyPool({
    db,
    yamlCore: {
      async ensure(batch, rows) {
        calls.push({ batch, rows })
        return { ok: true }
      },
      stop(batch) {
        stops.push(batch)
      },
    },
    ...opts,
  })
  t.after(() => {
    pool.stopScheduler()
    db.close()
  })
  return { pool, calls, stops }
}

test('YAML import preserves Reality settings and names, imports remote SOCKS directly, and leaves bindings untouched', async (t) => {
  const { pool, calls } = makePool(t)
  const old = pool.importLines('existing.example.com:1080').items[0]
  pool.bind(old.id, 'vm-live')
  const result = await pool.importYaml(yaml, { ownerUserId: 'tenant-a' })
  assert.equal(result.added, 2)
  assert.equal(pool.getProxyForVm('vm-live').id, old.id)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].rows.length, 1)
  const native = pool.state.proxies.find((p) => p.label === 'LA Reality')
  const descriptor = JSON.parse(native.native_config)
  assert.equal(descriptor.node.type, 'vless')
  assert.equal(descriptor.node['reality-opts']['short-id'], 'abcd1234')
  assert.equal(native.host, '127.0.0.1')
  const direct = pool.state.proxies.find((p) => p.label === 'Remote SOCKS')
  assert.equal(direct.host, 'socks.example.com')
  assert.equal(direct.native_config, undefined)
  assert.equal(direct.owner_user_id, 'tenant-a')
  assert.doesNotMatch(JSON.stringify(result), /secret|11111111|public-key|native_config/)
  pool.reload()
  assert.equal(JSON.parse(pool.state.proxies.find((p) => p.id === native.id).native_config).node.type, 'vless')
})

test('YAML reimport deduplicates across reload without replacing nodes or starting a core', async (t) => {
  const { pool, calls } = makePool(t)
  await pool.importYaml(yaml)
  pool.reload()
  const before = pool.state.proxies.map((p) => p.id)
  const result = await pool.importYaml(yaml)
  assert.equal(result.added, 0)
  assert.equal(result.skipped, 2)
  assert.equal(calls.length, 1)
  assert.deepEqual(
    pool.state.proxies.map((p) => p.id),
    before,
  )
})

test('invalid YAML and invalid node batches are rejected atomically without echoing secrets', async (t) => {
  const { pool, calls } = makePool(t)
  for (const source of [
    'proxies: [secret',
    'proxies: nope',
    'proxies: []',
    yaml + 'proxies: []',
    'proxies:\n - {type: vless, server: x, port: 443, password: secret}',
    'proxies:\n - {name: bad, type: file, server: x, port: 80, password: secret}',
    'proxies:\n - {name: bad, type: socks5, server: x, port: 1080, tls: false, dialer-proxy: other}',
  ]) {
    await assert.rejects(
      () => pool.importYaml(source),
      (err) => {
        assert.doesNotMatch(err.message, /secret/)
        return !!err.code
      },
    )
  }
  assert.equal(pool.state.proxies.length, 0)
  assert.equal(calls.length, 0)
})

test('core startup failure does not import a partial batch or change live proxies', async (t) => {
  const { pool } = makePool(t, {
    yamlCore: {
      async ensure() {
        return { ok: false, error: 'proxy_core_missing' }
      },
      stop() {},
    },
  })
  pool.importLines('existing.example.com:1080')
  await assert.rejects(() => pool.importYaml(yaml), { code: 'proxy_core_missing' })
  assert.equal(pool.state.proxies.length, 1)
})

test('native proxy credentials and connection endpoints cannot be edited outside its immutable YAML config', async (t) => {
  const { pool } = makePool(t)
  const result = await pool.importYaml(yaml)
  const id = result.items[0].id
  assert.equal(pool.update(id, { port: 42 }).error, 'yaml_proxy_connection_readonly')
  assert.equal(pool.update(id, { label: 'renamed' }).ok, true)
})

test('managed host-local adapters cannot be bound or autoallocated to remote cluster slots', async (t) => {
  const { pool } = makePool(t, { vmNodeOf: () => 'remote-node' })
  const result = await pool.importYaml(yaml.split('  - {name: Remote SOCKS')[0])
  assert.equal(pool.bind(result.items[0].id, 'vm-remote').error, 'yaml_proxy_host_only')
  assert.equal(pool.allocateForVm('vm-remote'), null)
})

test('YAML aliases, BOM and JSON node lists work; recursion, invalid credentials and injected config are refused', async (t) => {
  const { pool } = makePool(t)
  const source =
    '\ufeffbase: &base {type: socks5, server: socks.example.com, port: 1080}\nproxies:\n - {<<: *base, name: anchored}\n'
  assert.equal((await pool.importYaml(source)).added, 1)
  for (const node of [
    { name: 'bad', type: 'socks5', server: 'x', port: 1080, username: {}, password: 'secret' },
    { name: 'bad', type: 'socks5', server: 'x', port: true },
    { name: 'bad', type: 'socks5', server: 'x', port: 1080, password: 'secret' },
  ])
    await assert.rejects(() => pool.importYaml(JSON.stringify({ proxies: [node] })))
  await assert.rejects(() => pool.importYaml('proxies: &p [*p]'))
  await assert.rejects(() =>
    pool.importYaml('proxies:\n - {name: x, type: socks5, server: x, port: 1, __proto__: {polluted: true}}'),
  )
})

test('YAML limits and unsafe tags fail before importing, and root JSON node arrays are supported', async (t) => {
  const { pool } = makePool(t)
  for (const source of [
    null,
    '',
    'x'.repeat(1048577),
    'proxies: !!js/function "secret"',
    'proxy-providers: {remote: {type: http, url: "https://example.invalid/private"}}',
    JSON.stringify({
      proxies: Array.from({ length: 129 }, () => ({ name: 'n', type: 'socks5', server: 'x', port: 1 })),
    }),
  ])
    await assert.rejects(() => pool.importYaml(source), { code: 'invalid_proxy_yaml' })
  const result = await pool.importYaml('[{"name":"array node","type":"socks5","server":"example.invalid","port":1080}]')
  assert.equal(result.added, 1)
})

test('YAML save failure rolls back staged rows and stops only the new batch', async (t) => {
  const stopped = []
  const { pool } = makePool(t, {
    yamlCore: {
      async ensure() {
        return { ok: true }
      },
      stop(batch) {
        stopped.push(batch)
      },
    },
  })
  const old = pool.importLines('existing.example.com:1080').items[0]
  const save = pool.save.bind(pool)
  pool.save = () => {
    throw new Error('disk full')
  }
  await assert.rejects(() => pool.importYaml(yaml), /disk full/)
  assert.deepEqual(
    pool.state.proxies.map((p) => p.id),
    [old.id],
  )
  assert.equal(stopped.length, 1)
  pool.save = save
  pool.reload()
  assert.deepEqual(
    pool.state.proxies.map((p) => p.id),
    [old.id],
  )
})

test('YAML batch restoration starts each persisted batch once and deletion stops only its last node', async (t) => {
  const stopped = []
  const { pool, calls } = makePool(t)
  pool.yamlCore.stop = (batch) => stopped.push(batch)
  const source =
    yaml.split('  - {name: Remote SOCKS')[0] +
    `  - {name: Trojan, type: trojan, server: example.invalid, port: 443, password: synthetic}\n`
  const result = await pool.importYaml(source)
  pool.reload()
  await pool.restoreYamlProxies()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].rows.length, 2)
  pool.remove(result.items[0].id)
  assert.equal(stopped.length, 0)
  pool.remove(result.items[1].id)
  assert.equal(stopped.length, 1)
})

test('selective YAML import only adds checked node indexes and rejects an empty selection atomically', async (t) => {
  const { pool, calls } = makePool(t)
  const selected = await pool.importYaml(yaml, { selectedIndexes: [1] })
  assert.equal(selected.added, 1)
  assert.equal(pool.state.proxies[0].label, 'Remote SOCKS')
  assert.equal(calls.length, 0, 'selected ordinary SOCKS5 is imported directly')
  await assert.rejects(() => pool.importYaml(yaml, { selectedIndexes: [] }), { code: 'no_yaml_nodes_selected' })
  await assert.rejects(() => pool.importYaml(yaml, { selectedIndexes: '1' }), {
    code: 'invalid_proxy_selection',
  })
  await assert.rejects(() => pool.importYaml(yaml, { routeMode: 'fallback' }), {
    code: 'invalid_proxy_route_mode',
  })
  assert.equal(pool.state.proxies.length, 1)
})

test('selective YAML import distinguishes duplicate node names by index', async (t) => {
  const { pool } = makePool(t)
  const source = `proxies:
  - {name: Same, type: socks5, server: first.example.com, port: 1080}
  - {name: Same, type: socks5, server: second.example.com, port: 1080}
`
  const result = await pool.importYaml(source, { selectedIndexes: [1] })
  assert.equal(result.added, 1)
  assert.equal(pool.state.proxies[0].host, 'second.example.com')
})

test('local-proxy route wraps plain SOCKS5 in the core and probe reports the actual route mode', async (t) => {
  const probes = []
  const { pool, calls } = makePool(t, {
    probeTransport: async (url) => {
      probes.push(url)
      return { ok: true, status: 200, bytes: 64 }
    },
  })
  const result = await pool.importYaml(yaml, {
    selectedIndexes: [1],
    routeMode: 'local_proxy',
  })
  assert.equal(result.added, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].rows.length, 1)
  const descriptor = JSON.parse(calls[0].rows[0].native_config)
  assert.equal(descriptor.route_mode, 'local_proxy')
  assert.equal(result.items[0].route_mode, 'local_proxy')

  const probed = await pool.probeById(result.items[0].id)
  assert.equal(probed.probe.ok, true)
  assert.equal(probed.probe.route_mode, 'local_proxy')
  assert.equal(probed.probe.scope, 'transport')
  assert.equal(probes.length, 1)
  assert.match(probes[0], /^socks5h?:\/\//)
})

test('direct YAML route bypasses the local relay and still probes through the node', async (t) => {
  const probes = []
  const { pool, calls } = makePool(t, {
    probeRetryDelayMs: 0,
    probeTransport: async (url, options) => {
      probes.push({ url, options })
      return { ok: false, error: 'probe_transport_error:timeout' }
    },
  })
  const result = await pool.importYaml(yaml, {
    selectedIndexes: [0],
    routeMode: 'direct',
  })
  const descriptor = JSON.parse(calls[0].rows[0].native_config)
  assert.equal(descriptor.route_mode, 'direct')
  assert.equal(result.items[0].route_mode, 'direct')
  const probed = await pool.probeById(result.items[0].id)
  assert.equal(probed.probe.ok, false)
  assert.equal(probed.probe.route_mode, 'direct')
  assert.equal(probed.probe.error, 'probe_transport_error:timeout')
  assert.equal(probes.length, 4)
})

test('YAML transport probe retries the local-relay warm-up window', async (t) => {
  let attempts = 0
  const { pool } = makePool(t, {
    probeRetryDelayMs: 0,
    probeTransport: async () => {
      attempts += 1
      return attempts < 3
        ? { ok: false, error: 'probe_transport_error:tls_closed' }
        : { ok: true, status: 200, bytes: 64 }
    },
  })
  const imported = await pool.importYaml(yaml, {
    selectedIndexes: [0],
    routeMode: 'local_proxy',
  })
  const probed = await pool.probeById(imported.items[0].id)
  assert.equal(attempts, 3)
  assert.equal(probed.probe.ok, true)
  assert.equal(probed.probe.route_mode, 'local_proxy')
  assert.equal(probed.proxy.status, 'ok')
})

test('route changes stage a new listener before retiring the last old listener', async (t) => {
  const { pool, calls, stops } = makePool(t)
  const imported = await pool.importYaml(yaml, {
    selectedIndexes: [0],
    routeMode: 'direct',
  })
  const id = imported.items[0].id
  const batch = JSON.parse(pool.state.proxies[0].native_config).batch

  const changed = await pool.update(id, {
    route_mode: 'local_proxy',
    label: 'LA relayed',
  })
  assert.equal(changed.ok, true)
  assert.equal(changed.route_changed, true)
  assert.equal(changed.connection_changed, true)
  assert.notEqual(changed.proxy.port, imported.items[0].port)
  assert.equal(changed.proxy.route_mode, 'local_proxy')
  assert.equal(changed.proxy.label, 'LA relayed')
  assert.deepEqual(stops, [batch])
  assert.equal(calls.length, 2)
  assert.equal(JSON.parse(calls[1].rows[0].native_config).route_mode, 'local_proxy')

  const labelOnly = await pool.update(id, { label: 'LA relayed 2' })
  assert.equal(labelOnly.ok, true)
  assert.equal(labelOnly.route_changed, false)
  assert.equal(calls.length, 2, 'label-only edit must not restart the core')
  assert.equal(stops.length, 1)
})

test('failed YAML staging leaves previous listener and config untouched', async (t) => {
  let calls = 0
  const stops = []
  const { pool } = makePool(t, {
    yamlCore: {
      async ensure() {
        calls += 1
        return calls === 2 ? { ok: false, error: 'route_core_failed' } : { ok: true }
      },
      stop(batch) {
        stops.push(batch)
      },
    },
  })
  const imported = await pool.importYaml(yaml, {
    selectedIndexes: [0],
    routeMode: 'direct',
  })
  const id = imported.items[0].id
  const before = pool.state.proxies[0].native_config

  const failed = await pool.update(id, { route_mode: 'local_proxy' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'route_core_failed')
  assert.equal(pool.state.proxies[0].native_config, before)
  assert.equal(pool.publicProxy(pool.state.proxies[0]).route_mode, 'direct')
  assert.equal(calls, 2)
  assert.equal(stops.length, 1)
  assert.notEqual(stops[0], JSON.parse(before).batch)
})

test('plain SOCKS5 supports relay switching and colliding native routes remain blocked', async (t) => {
  const { pool } = makePool(t)
  const plain = await pool.importYaml(yaml, {
    selectedIndexes: [1],
    routeMode: 'direct',
  })
  assert.equal((await pool.update(plain.items[0].id, { route_mode: 'local_proxy' })).ok, true)

  await pool.importYaml(yaml, { selectedIndexes: [0], routeMode: 'direct' })
  const relayed = await pool.importYaml(yaml, {
    selectedIndexes: [0],
    routeMode: 'local_proxy',
  })
  const direct = pool.state.proxies.find(
    (row) => row.label === 'LA Reality' && JSON.parse(row.native_config).route_mode === 'direct',
  )
  const conflict = await pool.update(direct.id, { route_mode: 'local_proxy' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error, 'proxy_route_conflict')
  assert.equal(relayed.added, 1)
  assert.equal((await pool.update(direct.id, { route_mode: 'invalid' })).error, 'invalid_proxy_route_mode')
})

test('full Clash exports ignore host routing settings while preserving reused node defaults', async (t) => {
  const { pool } = makePool(t)
  const source =
    `interface-name: en0\nrouting-mark: 123\nbase: &base {type: socks5, server: example.invalid, port: 1080}\nproxies:\n` +
    Array.from({ length: 30 }, (_, i) => ` - {<<: *base, name: node-${i}}\n`).join('')
  const result = await pool.importYaml(source)
  assert.equal(result.added, 1)
  assert.equal(result.skipped, 29)
})
