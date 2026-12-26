import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { OFFICIAL_BRIDGE_FILES } from '../../src/lib/transport/codex-native-release.mjs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { ProxyPool } from '../../src/lib/vm/proxy-pool.mjs'

function makeCreateHandler(project, body, proxyPool, accountQuota, extra = {}) {
  if (body.browser === undefined) {
    fs.mkdirSync(path.join(project, '.runtime'), { recursive: true })
    fs.writeFileSync(path.join(project, '.runtime/browser-images.json'), JSON.stringify({ schema: 1, images: [{
      id: 'chrome', name: 'Chrome', version: '1', arch: process.arch, image: 'sha256:' + 'a'.repeat(64),
      binary: '/opt/browser/chrome/chrome', network_policy: 2,
    }] }))
    if (!proxyPool) {
      proxyPool = new ProxyPool({ dataDir: project, geoLookup: async () => ({ ok: false, error: 'offline' }) })
      proxyPool.stopScheduler()
      proxyPool.ensureLocal()
    }
  }
  const response = {}
  const handlePanel = createPanelHandler({
    cfg: { paths: { project } },
    ...(accountQuota ? { accountQuota } : {}),
    ...(extra.routingConfig ? { routingConfig: extra.routingConfig } : {}),
    ...(extra.probeLocalKvm ? { probeLocalKvm: extra.probeLocalKvm } : {}),
    requireAuth(req) {
      req.apiKeyKind = 'master'
      req.panelRole = 'admin'
      return true
    },
    json(_res, status, payload) {
      response.status = status
      response.body = payload
      return true
    },
    readBody: async () => body,
    proxyPool: proxyPool || {
      allocateForVm() {
        throw new Error('no healthy SOCKS5')
      },
      getProxyForVm() {
        return null
      },
    },
  })
  return { handlePanel, response }
}

test('fresh rebuild of a stopped official container succeeds and waits for login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vmapi-reset-'))
  const previousPath = process.env.PATH
  t.after(() => {
    process.env.PATH = previousPath
    fs.rmSync(root, { recursive: true, force: true })
  })
  const vm = {
    id: 'vm-42', family: 'codex', codex_backend: 'official_native', native_handoff_required: false,
    status: 'stopped', proxy: { id: 'px-local' }, runtime: { type: 'docker', native_namespace: 'test-reset' },
  }
  fs.mkdirSync(path.join(root, 'vms'))
  const record = path.join(root, 'vms/vm-42.json')
  fs.writeFileSync(record, JSON.stringify(vm))
  const info = { Id: 'test-id', State: { Running: false }, Config: { Labels: {
    'vm2api.account': vm.id, 'vm2api.deployment': vm.runtime.native_namespace, 'vm2api.native.role': 'codex-account-v1',
  } } }
  fs.writeFileSync(path.join(root, 'docker'), `#!/bin/sh
case "$*" in
  "inspect test-reset-42") echo '${JSON.stringify([info])}' ;;
  "rm test-id") exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  process.env.PATH = root
  const invalid = makeCreateHandler(root, { mode: 'typo' })
  await invalid.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/vm-42/reset'))
  assert.equal(invalid.response.status, 400)
  assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), vm)
  const { handlePanel, response } = makeCreateHandler(root, { mode: 'traits' })
  await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/vm-42/reset'))
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.data.destroyed, 'removed')
  assert.equal(response.body.data.recreated, true)
  const saved = JSON.parse(fs.readFileSync(record, 'utf8'))
  assert.equal(saved.status, 'stopped')
  assert.equal(saved.schedulable, false)
  assert.equal(saved.schedule_disabled_reason, 'no_credential')
})

test('Docker create persists only an explicitly requested CPU quota, never legacy vcpus', async () => {
  for (const machine of [{ vcpus: 4 }, { docker_cpus: 0 }, { docker_cpus: 0.5 }]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-create-cpu-'))
    try {
      const { handlePanel, response } = makeCreateHandler(root, {
        runtime_type: 'docker',
        machine,
        start: false,
        auto_allocate_proxy: false,
      })
      await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
      assert.equal(response.status, 200, JSON.stringify(response.body))
      const vm = response.body.data.vm
      const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', `${vm.id}.json`), 'utf8'))
      assert.equal(saved.machine.docker_cpus, machine.docker_cpus)
      assert.equal(Object.hasOwn(saved.machine, 'docker_cpus'), Object.hasOwn(machine, 'docker_cpus'))
      assert.equal(saved.status, 'stopped')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test('Docker create rejects invalid CPU quotas before persisting a slot', async () => {
  for (const docker_cpus of [-1, 0.001, 17, '0.5', null]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-create-cpu-invalid-'))
    try {
      const { handlePanel, response } = makeCreateHandler(root, {
        runtime_type: 'docker',
        machine: { docker_cpus },
        start: false,
        auto_allocate_proxy: false,
      })
      await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
      assert.equal(response.status, 400)
      assert.equal(response.body.error.code, 'invalid_machine')
      assert.deepEqual(
        fs.readdirSync(path.join(root, 'vms')).filter((name) => name.endsWith('.json')),
        [],
      )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test('auto-numbering skips ids a deleted VM left behind in account history', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-create-history-'))
  try {
    fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
    fs.writeFileSync(path.join(root, 'vms', 'vm-01.json'), JSON.stringify({ id: 'vm-01', name: '01' }))
    // vm-02 was deleted; its account row (with email and spend) still carries vm_id 'vm-02'.
    const accountQuota = { snapshot: () => ({ accounts: [{ account_id: 'uuid-old', vm_id: 'vm-02' }] }) }
    const { handlePanel, response } = makeCreateHandler(
      root,
      { start: false, auto_allocate_proxy: false },
      undefined,
      accountQuota,
    )
    await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(response.status, 200, response.body?.error?.message || JSON.stringify(response.body))
    assert.equal(response.body?.data?.vm?.id, 'vm-03', 'a fresh slot must not inherit vm-02 history')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('create binds an explicitly chosen exit instead of auto-allocating', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-create-exit-'))
  const pool = new ProxyPool({ dataDir: root, geoLookup: async () => ({ ok: false, error: 'offline' }) })
  pool.stopScheduler()
  try {
    const socks = pool.importLines('1.2.3.4:1080').items[0].id
    const local = pool.ensureLocal().proxy.id
    const { handlePanel, response } = makeCreateHandler(root, { start: false, proxy_id: local }, pool)
    await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(response.status, 200, response.body?.error?.message || JSON.stringify(response.body))
    const id = response.body?.data?.vm?.id
    assert.equal(pool.getProxyForVm(id)?.id, local)
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', `${id}.json`), 'utf8'))
    assert.equal(saved.proxy.id, local)
    assert.equal(saved.proxy_cli_enabled, true)
    assert.deepEqual(
      pool.snapshot().proxies.find((p) => p.id === socks).bound_vm_ids,
      [],
      'the healthier SOCKS row must stay free',
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('create stamps docker machine from routing defaults', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-create-machine-'))
  try {
    const { handlePanel, response } = makeCreateHandler(root, {
      name: 'docker-slot',
      start: false,
      auto_allocate_proxy: false,
    })
    await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(response.status, 200, response.body?.error?.message || JSON.stringify(response.body))
    const id = response.body?.data?.vm?.id
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', `${id}.json`), 'utf8'))
    assert.equal(saved.runtime.type, 'docker')
    assert.equal(saved.machine.memory, '512m')
    assert.equal(saved.machine.vcpus, 2)
    assert.equal(response.body.data.vm.runtime_type, 'docker')
    assert.equal(response.body.data.vm.machine.memory, '512m')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('create refuses an unknown or full exit before writing the slot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-create-exit-bad-'))
  const pool = new ProxyPool({ dataDir: root, geoLookup: async () => ({ ok: false, error: 'offline' }) })
  pool.stopScheduler()
  try {
    const missing = makeCreateHandler(root, { id: 'vm-x', start: false, proxy_id: 'px-nope' }, pool)
    await missing.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(missing.response.status, 404)

    const local = pool.ensureLocal().proxy.id
    pool.updateConfig({ bind_limit: 1 })
    pool.stopScheduler()
    pool.bind(local, 'vm-other')
    const full = makeCreateHandler(root, { id: 'vm-x', start: false, proxy_id: local }, pool)
    await full.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(full.response.status, 409)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-x.json')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('create rejects virtual machines after removal', async () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'docker-only-create-'))
 try { const {handlePanel,response}=makeCreateHandler(root,{runtime_type:'kvm',start:false});await handlePanel({method:'POST'},{},new URL('http://localhost/api/panel/vms/create'));assert.equal(response.status,400);assert.equal(response.body.error.code,'unsupported_runtime') }
 finally {fs.rmSync(root,{recursive:true,force:true})}
})

test('create rejects an invalid machine override with 400', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-create-machine-bad-'))
  try {
    const { handlePanel, response } = makeCreateHandler(root, {
      start: false,
      auto_allocate_proxy: false,
      machine: { memory: '3t' },
    })
    await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(response.status, 400)
    assert.equal(response.body?.error?.code, 'invalid_machine')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('GET /vms/create-options is available to a tenant user', async () => {
  const response = {}
  const handlePanel = createPanelHandler({
    cfg: { paths: { project: os.tmpdir() } },
    routingConfig: { vm: { memory: '4g', default_runtime: 'kvm', allow_tcg: true } },
    probeLocalKvm: async () => ({ ok: true, accel: 'tcg', error: null }),
    requireAuth(req) {
      req.panelUser = 'tenant'
      req.apiKeyKind = 'session'
      req.panelRole = 'user'
      req.panelUserId = 'u-1'
      return true
    },
    json(_res, status, payload) {
      response.status = status
      response.body = payload
      return true
    },
    readBody: async () => ({}),
  })
  const handled = await handlePanel({ method: 'GET' }, {}, new URL('http://localhost/api/panel/vms/create-options'))
  assert.equal(handled, true)
  assert.equal(response.status, 200, response.body?.error?.message || JSON.stringify(response.body))
  assert.equal(response.body?.ok, true)
  assert.equal(response.body.data.vm.memory, '4g')
  assert.equal(response.body.data.vm.default_runtime, 'docker')
  assert.equal(response.body.data.kvm, undefined)
})

function releaseFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-release-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hash = (v) => createHash('sha256').update(v).digest('hex')
  const release = { schema: 2, id: 'a'.repeat(64), sha256: hash('official'), package_files: { 'bin/codex': hash('official'), 'resources/helper': hash('helper') }, bridge_files: {} }
  const write = (p, data, mode = 0o644) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data, { mode }) }
  const source = path.join(root, 'bin/official-codex', release.sha256, 'package')
  write(path.join(source, 'bin/codex'), 'official', 0o755)
  write(path.join(source, 'resources/helper'), 'helper')
  for (const name of OFFICIAL_BRIDGE_FILES) { release.bridge_files[name] = hash(name); write(path.join(root, 'src/lib/transport', name), name) }
  write(path.join(root, '.runtime/native-client-release.json'), JSON.stringify(release))
  return { root, release, source, target: path.join(root, 'vms/vm-06/cli-home/.kin/official-codex', release.id) }
}


test('new stopped account installs the published official client before create succeeds', async (t) => {
  const { root, release } = releaseFixture(t)
  const { handlePanel, response } = makeCreateHandler(root, { start: false, auto_allocate_proxy: false })
  await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
  assert.equal(response.status, 200, JSON.stringify(response.body))
  const vm = response.body.data.vm
  assert.equal(vm.status, 'stopped')
  const stored = JSON.parse(fs.readFileSync(path.join(root, 'vms', vm.id + '.json')))
  assert.equal(stored.browser_environment.kernel, 'chrome')
  assert.equal(stored.browser_environment.network_policy, 2)
  assert.equal(stored.codex_backend, 'official_native')
  assert.equal(stored.proxy_cli_enabled, true)
  const base = path.join(root, 'vms', vm.id, 'cli-home/.kin/official-codex', release.id)
  assert.equal(fs.readFileSync(path.join(base, 'package/bin/codex'), 'utf8'), 'official')
  assert.equal(fs.readFileSync(path.join(base, 'codex-native-server.mjs'), 'utf8'), 'codex-native-server.mjs')
})

test('invalid official package rejects account creation instead of reporting success', async (t) => {
  const { root, source } = releaseFixture(t)
  fs.writeFileSync(path.join(source, 'resources/helper'), 'corrupt')
  const { handlePanel, response } = makeCreateHandler(root, { start: false, auto_allocate_proxy: false })
  await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
  assert.equal(response.status, 503)
  assert.equal(response.body.error.code, 'official_client_install_failed')
  assert.equal(fs.readdirSync(path.join(root, 'vms')).filter((name) => /^vm-.*\.json$/.test(name)).length, 0)
})

test('create Docker writes custom resources and device fingerprint before returning success',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'docker-custom-create-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 const {handlePanel,response}=makeCreateHandler(root,{start:false,auto_allocate_proxy:false,hardware:{resources:{memory:'3g',docker_cpus:1.75},identity:{hostname:'custom-workstation',machine_id:'a'.repeat(32),mac:'02:12:34:56:78:90',logical_cpus:'6',ram_gb:'12',board_name:'Test board'}}})
 await handlePanel({method:'POST'},{},new URL('http://localhost/api/panel/vms/create'))
 assert.equal(response.status,200,JSON.stringify(response.body))
 const vm=JSON.parse(fs.readFileSync(path.join(root,'vms',response.body.data.vm.id+'.json')))
 assert.equal(vm.machine.memory,'3g');assert.equal(vm.machine.docker_cpus,1.75);assert.equal(vm.fingerprint.hostname,'custom-workstation')
 assert.equal(fs.readFileSync(path.join(root,'vms',vm.id,'kvm/fingerprint/system/hardware/mac'),'utf8').trim(),'02:12:34:56:78:90')
 const system=path.join(root,'vms',vm.id,'kvm/fingerprint/system')
 assert.equal(fs.readFileSync(path.join(system,'hardware/logical_cpus'),'utf8').trim(),'6')
 assert.equal(Number(fs.readFileSync(path.join(system,'hardware/ram_bytes'))),12 * 2 ** 30)
 assert.equal(fs.readFileSync(path.join(system,'dmi/id/board_name'),'utf8').trim(),'Test board')
 assert.equal(vm.hardware_restart_required,false)
})

test('new browser account requires a bound proxy and preserves a stopped browser environment', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-create-'))
  try {
    fs.mkdirSync(path.join(root, '.runtime'))
    const image = 'sha256:' + 'a'.repeat(64)
    fs.writeFileSync(path.join(root, '.runtime/browser-images.json'), JSON.stringify({ schema: 1, images: [
      { id: 'standard-156', name: 'Chromium', version: '156', arch: process.arch, network_policy: 2, image, binary: '/opt/browser/standard/chrome' },
    ] }))
    const pool = new ProxyPool({ dataDir: root, geoLookup: async () => ({ ok: false, error: 'offline' }) })
    pool.stopScheduler()
    const url = new URL('http://localhost/api/panel/vms/create')
    const body = { id: 'vm-browser', browser: { kernel: 'standard-156' }, kernel: 'ubuntu-24.04', start: true }
    const unavailable = makeCreateHandler(root, body, pool)
    await unavailable.handlePanel({ method: 'POST' }, {}, url)
    assert.equal(unavailable.response.status, 409)
    assert.equal(unavailable.response.body.error.code, 'proxy_required')
    assert.equal(fs.existsSync(path.join(root, 'vms/vm-browser.json')), false)

    const proxy = pool.ensureLocal()
    const { handlePanel, response } = makeCreateHandler(root, body, pool)
    await handlePanel({ method: 'POST' }, {}, url)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', response.body.data.vm.id + '.json')))
    assert.equal(saved.browser_environment.image, image)
    assert.equal(saved.proxy.id, proxy.proxy.id)
    assert.equal(saved.proxy_cli_enabled, true)
    assert.equal(saved.timezone, null)
    assert.equal(saved.timezone_source, 'proxy_geo')
    assert.equal(saved.status, 'stopped')
    assert.equal(saved.schedulable, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
test('browser account rejects unavailable kernel before any account record is created', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-create-invalid-'))
  try {
    const { handlePanel, response } = makeCreateHandler(root, { browser: { kernel: 'invented' }, start: false })
    await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(response.status, 400)
    assert.deepEqual(fs.readdirSync(path.join(root, 'vms')).filter(name => name.endsWith('.json')), [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('browser import rejects manual timezone/region/language even in crafted API requests', async () => {
  for (const manual of [{ timezone: 'UTC' }, { locale: 'en_US.UTF-8' }, { region: 'custom' }]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-managed-env-'))
    try {
      fs.mkdirSync(path.join(root, '.runtime'))
      fs.writeFileSync(path.join(root, '.runtime/browser-images.json'), JSON.stringify({ schema: 1, images: [
        { id: 'standard-156', name: 'Chromium', version: '156', arch: process.arch, network_policy: 2, image: 'sha256:' + 'a'.repeat(64), binary: '/opt/browser/standard/chrome' },
      ] }))
      const { handlePanel, response } = makeCreateHandler(root, { browser: { kernel: 'standard-156' }, start: false, ...manual })
      await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/create'))
      assert.equal(response.status, 400, JSON.stringify(response.body))
      assert.match(response.body.error.message, /代理/)
      assert.equal(fs.readdirSync(path.join(root, 'vms')).some(name => name.endsWith('.json')), false)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }
})
