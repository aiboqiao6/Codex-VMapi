import test from 'node:test'
import assert from 'node:assert/strict'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

async function request(body, pool, role = 'admin') {
  return requestAt('POST', '/api/panel/proxies/import', body, pool, role)
}

async function requestAt(method, path, body, pool, role = 'admin') {
  const response = {}
  const handle = createPanelHandler({
    cfg: { paths: { project: '/tmp/unused-yaml-import' } },
    requireAuth(req) {
      req.apiKeyKind = role === 'user' ? 'session' : 'master'
      req.panelUser = 'tenant-a'
      req.panelRole = role
      req.panelUserId = 'tenant-a'
      return true
    },
    readBody: async () => body,
    json(_res, status, payload) {
      Object.assign(response, { status, payload })
      return true
    },
    proxyPool: pool,
  })
  await handle({ method }, {}, new URL(`http://localhost${path}`))
  return response
}

test('YAML route imports without binding or reloading and preserves tenant ownership', async () => {
  const calls = []
  const r = await request(
    { format: 'yaml', text: 'proxies: []' },
    {
      async importYaml(text, opts) {
        calls.push({ text, opts })
        return { added: 1, skipped: 0, items: [] }
      },
    },
    'user',
  )
  assert.equal(r.status, 200)
  assert.equal(calls[0].opts.ownerUserId, 'tenant-a')
  assert.equal(r.payload.data.bound, null)
  assert.equal(r.payload.data.worker, null)
})

test('YAML rejects inline bind before importing so it cannot interrupt a live slot', async () => {
  const r = await request({ format: 'yaml', text: 'proxies: []', bind_vm_id: 'vm-live' }, {})
  assert.equal(r.status, 400)
  assert.equal(r.payload.error.code, 'yaml_import_bind_unsupported')
})

test('YAML validation failures return actionable errors without document excerpts', async () => {
  const r = await request(
    { format: 'yaml', text: 'bad' },
    {
      async importYaml() {
        const err = new Error('YAML 配置无效')
        err.code = 'invalid_proxy_yaml'
        err.status = 400
        throw err
      },
    },
  )
  assert.equal(r.status, 400)
  assert.equal(r.payload.error.code, 'invalid_proxy_yaml')
})

test('plain SOCKS import remains compatible', async () => {
  let text
  const r = await request(
    { text: 'socks.example.com:1080' },
    {
      importLines(value) {
        text = value
        return { added: 1, items: [] }
      },
    },
  )
  assert.equal(r.status, 200)
  assert.equal(text, 'socks.example.com:1080')
})

test('pasted YAML is detected even when a legacy client sends format=lines', async () => {
  const source =
    '# exported config\nmixed-port: 7890\nproxies:\n  - {name: test, type: socks5, server: example.invalid, port: 1080}\n'
  let imported
  const r = await request(
    { text: source, format: 'lines' },
    {
      async importYaml(text) {
        imported = text
        return { added: 1, items: [] }
      },
      importLines() {
        assert.fail('YAML must never reach the line importer')
      },
    },
  )
  assert.equal(r.status, 200)
  assert.equal(imported, source.trim())
})

test('Markdown-fenced YAML is normalized before importing and cannot bind inline', async () => {
  let imported
  const source = '```yaml\nproxies: []\n```'
  const pool = {
    async importYaml(text) {
      imported = text
      return { added: 0, items: [] }
    },
  }
  assert.equal((await request({ text: source }, pool)).status, 200)
  assert.equal(imported, 'proxies: []')
  const rejected = await request({ text: source, bind_vm_id: 'vm-live' }, {})
  assert.equal(rejected.status, 400)
  assert.equal(rejected.payload.error.code, 'yaml_import_bind_unsupported')
})

test('panel forwards selected node indexes and route mode to YAML import', async () => {
  let imported
  const r = await request(
    {
      text: 'proxies:\n  - {name: one, type: socks5, server: one.example, port: 1080}\n',
      selected_indexes: [0],
      route_mode: 'local_proxy',
    },
    {
      async importYaml(text, extra) {
        imported = { text, extra }
        return { added: 1, items: [] }
      },
    },
  )
  assert.equal(r.status, 200)
  assert.deepEqual(imported.extra.selectedIndexes, [0])
  assert.equal(imported.extra.routeMode, 'local_proxy')
})

test('panel forwards route mode when editing an existing proxy', async () => {
  let updated
  const r = await requestAt(
    'PUT',
    '/api/panel/proxies/px-existing',
    { route_mode: 'pool_proxy', relay_proxy_id: 'px-relay' },
    {
      snapshot: () => ({ proxies: [{ id: 'px-existing', bound_vm_ids: [] }] }),
      async update(id, patch) {
        updated = { id, patch }
        return {
          ok: true,
          proxy: { id, route_mode: patch.route_mode },
          route_changed: true,
          connection_changed: false,
        }
      },
    },
  )
  assert.equal(r.status, 200)
  assert.deepEqual(updated, {
    id: 'px-existing',
    patch: { route_mode: 'pool_proxy', relay_proxy_id: 'px-relay' },
  })
  assert.equal(r.payload.data.proxy.route_mode, 'pool_proxy')
  assert.equal(r.payload.data.core_restarted, false)
})
