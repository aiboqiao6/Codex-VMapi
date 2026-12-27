import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { ProxyPool } from '../../src/lib/vm/proxy-pool.mjs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { readCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { isLocalEgressProxy } from '../../src/lib/vm/egress.mjs'
import { buildVmPackage, commitVmPackage, parseVmPackage } from '../../src/lib/vm/vm-package.mjs'
import { residentCooldownActive } from '../../src/lib/pool/resident-account-policy.mjs'
import { patchVmRecord } from '../../src/lib/vm/vm-registry.mjs'
import { ensureSlotComputer } from '../../src/lib/identity/slot-computer.mjs'

function codexPackage(id, token = 'fixture-oat01-PACKAGE') {
  return buildVmPackage({
    vm: {
      id,
      name: 'finished',
      platform: 'openai',
      family: 'codex',
      kernel: 'ubuntu-24.04',
      timezone: 'Asia/Tokyo',
      timezone_source: 'manual',
      locale: 'en_US.UTF-8',
      note: 'ready',
      region: 'ap-northeast-1',
      inference_engine: 'rust',
      dataplane: 'wrap',
      proxy_cli_enabled: true,
      schedulable: true,
      schedule_manual: false,
      policy: {
        maxConcurrency: 3,
        concurrencyOverride: true,
        maxRpm: 12,
        rpmOverride: true,
        weight: 4,
        inflight: 9,
        active_hours: { start: '20:00', end: '08:00', timezone: 'asia/tokyo', days: [5, 1] },
      },
      stats: { requests: 40 },
    },
    proxy: { host: '127.0.0.2', port: 1, username: 'alice', password: 's3cret' },
    proxyLabel: 'exit-a',
    codexAccounts: [{
      type: 'oauth',
      access_token: token,
      refresh_token: 'fixture-ort01-PACKAGE', id_token: 'fixture-id',
      expires_at: 1_900_000_000,
      email: 'slot@example.com',
    }],
  })
}

function seedBrowser(root) {
  if (!fs.existsSync(path.join(root, '.runtime'))) {
    fs.mkdirSync(path.join(root, '.runtime'))
    fs.writeFileSync(path.join(root, '.runtime/browser-images.json'), JSON.stringify({ schema: 1, images: [{
      id: 'chrome', name: 'Chrome', version: '1', arch: process.arch, image: 'sha256:' + 'a'.repeat(64),
      binary: '/opt/browser/chrome/chrome', network_policy: 2,
    }] }))
  }
}

function makeHandler(project, body, { pool, role = 'admin', panelUsers = null } = {}) {
  const response = {}
  const handlePanel = createPanelHandler({
    cfg: { paths: { project } },
    proxyPool: pool,
    panelUsers,
    packageImportBringUp: false,
    requireAuth(req) {
      if (role === 'admin') {
        req.apiKeyKind = 'master'
        req.panelRole = 'admin'
      } else {
        req.panelUser = 'member'
        req.panelRole = 'user'
        req.panelUserId = 'user-1'
      }
      return true
    },
    json(_res, status, payload) {
      response.status = status
      response.body = payload
      return true
    },
    readBody: async () => body,
  })
  return { handlePanel, response }
}

function makePool(t) {
  const db = createDatabase({ dbPath: ':memory:' })
  const pool = new ProxyPool({ db })
  t.after(() => {
    pool.stopScheduler()
    db.close()
  })
  return pool
}

test('GPT package credential import records a login and starts protection immediately', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-package-login-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pool = makePool(t)
  seedBrowser(root)
  const parsed = parseVmPackage(buildVmPackage({
    vm: { id: 'vm-codex', platform: 'openai', family: 'codex', kernel: 'ubuntu-24.04' },
    proxy: { host: '127.0.0.2', port: 1, username: 'fixture', password: 'fixture' },
    codexAccounts: [{ access_token: 'fixture-access', refresh_token: 'fixture-refresh', id_token: 'fixture-id' }],
  }))
  const now = Date.now()
  const result = await commitVmPackage({ projectRoot: root, parsed, mode: 'create', proxyPool: pool })
  assert.equal(result.ok, true, result.error?.message)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-codex.json'), 'utf8'))
  assert.equal(saved.codex_backend, 'official_native')
  assert.equal(saved.browser_environment.kernel, 'chrome')
  const computer = ensureSlotComputer(root, saved)
  assert.equal(computer.created, false)
  assert.equal(computer.guest_machine_id, saved.fingerprint.guest_machine_id)
  assert.equal(readCodexAccounts(root, saved.id)[0]?.id_token, 'fixture-id')
  assert.ok(saved.resident_protection.login_at >= now)
  assert.equal(residentCooldownActive(saved), true)

  patchVmRecord(root, 'vm-codex', { account_health: { status: 'login_required' } })
  const recovered = await commitVmPackage({
    projectRoot: root, parsed, mode: 'update', targetId: 'vm-codex', proxyPool: pool,
  })
  assert.equal(recovered.ok, true, recovered.error?.message)
  assert.deepEqual(ensureSlotComputer(root, recovered.vm), computer)
  assert.equal(recovered.vm.account_health.trigger, 'reauthorization')
  assert.ok(Date.parse(recovered.vm.account_health.next_test_at) >= now + 10_800_000)
})

test('package keeps traits, SOCKS password and token, and drops runtime', () => {
  const doc = codexPackage('vm-pkg')
  assert.equal(doc.type, 'vm2api-vm-package')
  assert.equal(doc.proxy.password, 's3cret')
  assert.equal(doc.credential.accounts[0].access_token, 'fixture-oat01-PACKAGE')
  assert.equal(doc.vm.stats, undefined)
  assert.equal(doc.vm.policy.inflight, undefined)
  assert.equal(doc.vm.timezone, 'Asia/Tokyo')
  const parsed = parseVmPackage(doc)
  assert.equal(parsed.ok, true, parsed.error?.message)
  assert.equal(parsed.value.proxy.password, 's3cret')
  assert.equal(parsed.value.vm.policy.maxConcurrency, 3)
  assert.deepEqual(parsed.value.vm.policy.active_hours, {
    start: '20:00',
    end: '08:00',
    timezone: 'Asia/Tokyo',
    days: [1, 5],
  })
  assert.equal(parsed.value.vm.persona_preset, undefined)
})

test('package export keeps a window whose stored fields are partly invalid', () => {
  const doc = buildVmPackage({
    vm: {
      id: 'vm-loose',
      platform: 'openai',
      family: 'codex',
      policy: { active_hours: { start: '08:00', end: '22:00', days: [], timezone: 'Bad/Zone' } },
    },
  })
  assert.deepEqual(doc.vm.policy.active_hours, { start: '08:00', end: '22:00' })
  const plain = buildVmPackage({ vm: { id: 'vm-plain', platform: 'openai', family: 'codex', policy: {} } })
  assert.equal(plain.vm.policy.active_hours, null)
  const parsed = parseVmPackage(plain)
  assert.equal(parsed.ok, true, parsed.error?.message)
  assert.equal(parsed.value.vm.policy.active_hours, null)
})

test('import creates the slot and rolls a colliding id forward', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-pkg-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pool = makePool(t)
  seedBrowser(root)
  const doc = codexPackage('vm-pkg')
  const first = makeHandler(root, doc, { pool })
  await first.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  assert.equal(first.response.status, 201, first.response.body?.error?.message)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-pkg.json'), 'utf8'))
  assert.equal(saved.id, 'vm-pkg')
  assert.equal(saved.status, 'stopped')
  assert.equal(saved.name, 'finished')
  assert.equal(saved.codex_backend, 'official_native')
  assert.equal(saved.persona_preset, undefined)
  assert.equal(saved.runtime.type, 'docker')
  assert.equal(saved.machine.memory, '512m')
  assert.equal(saved.policy.maxConcurrency, 3)
  assert.equal(saved.stats.requests, undefined)
  assert.equal(saved.proxy.host, '127.0.0.2')
  assert.equal(saved.proxy.password, 's3cret')
  assert.equal(saved.proxy_cli_enabled, true)
  assert.equal(saved.codex.access_token, undefined)
  const cred = readCodexAccounts(root, 'vm-pkg')[0]
  assert.equal(cred.access_token, 'fixture-oat01-PACKAGE')
  assert.equal(pool.ensureSocks({ host: '127.0.0.2', port: 1, username: 'alice', password: 's3cret' }).created, false)

  const again = makeHandler(root, doc, { pool })
  await again.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  assert.equal(again.response.status, 201, again.response.body?.error?.message)
  assert.equal(again.response.body.data.renamed_from, 'vm-pkg')
  const nextId = again.response.body.data.vm.id
  assert.equal(nextId, 'vm-01')
  const still = readCodexAccounts(root, 'vm-pkg')[0]
  assert.equal(still.access_token, 'fixture-oat01-PACKAGE')
  const moved = JSON.parse(fs.readFileSync(path.join(root, 'vms', `${nextId}.json`), 'utf8'))
  assert.equal(moved.proxy.host, '127.0.0.2')
  assert.equal(moved.codex_backend, 'official_native')
  assert.equal(moved.name, 'finished')
})

test('write-back updates the current slot and leaves runtime counters', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-pkg-put-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pool = makePool(t)
  seedBrowser(root)
  const created = makeHandler(root, codexPackage('vm-pkg'), { pool })
  await created.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  assert.equal(created.response.status, 201, created.response.body?.error?.message)
  const file = path.join(root, 'vms', 'vm-pkg.json')
  const before = JSON.parse(fs.readFileSync(file, 'utf8'))
  before.stats = { requests: 40 }
  before.policy.inflight = 7
  before.status = 'running'
  fs.writeFileSync(file, JSON.stringify(before))

  const edited = codexPackage('other-id', 'fixture-oat01-REPLACED')
  edited.vm.name = 'renamed'
  const put = makeHandler(root, edited, { pool })
  await put.handlePanel({ method: 'PUT' }, {}, new URL('http://localhost/api/panel/vms/vm-pkg/package'))
  assert.equal(put.response.status, 409)
  assert.equal(readCodexAccounts(root, 'vm-pkg')[0].access_token, 'fixture-oat01-PACKAGE')
  patchVmRecord(root, 'vm-pkg', {status:'stopped'})
  await put.handlePanel({ method: 'PUT' }, {}, new URL('http://localhost/api/panel/vms/vm-pkg/package'))
  assert.equal(put.response.status, 200, put.response.body?.error?.message)
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.id, 'vm-pkg')
  assert.equal(saved.name, 'renamed')
  assert.equal(saved.status, 'stopped')
  assert.equal(saved.stats.requests, 40)
  assert.equal(saved.policy.inflight, 7)
  assert.equal(fs.existsSync(path.join(root, 'vms', 'other-id.json')), false)
  const cred = readCodexAccounts(root, 'vm-pkg')[0]
  assert.equal(cred.access_token, 'fixture-oat01-REPLACED')
})

test('local egress imports as px-local and codex tokens stay out of vm.json', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-pkg-kind-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pool = makePool(t)
  seedBrowser(root)
  const local = codexPackage('vm-local')
  local.proxy = { kind: 'local' }
  const localRes = makeHandler(root, local, { pool })
  await localRes.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  assert.equal(localRes.response.status, 201, localRes.response.body?.error?.message)
  const localVm = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-local.json'), 'utf8'))
  assert.equal(isLocalEgressProxy(localVm.proxy), true)
  assert.equal(localVm.proxy_cli_enabled, true)

  const codex = {
    type: 'vm2api-vm-package',
    version: 1,
    vm: {
      id: 'vm-gpt',
      name: 'gpt',
      platform: 'openai',
      family: 'codex',
      kernel: 'ubuntu-24.04',
      timezone: 'America/Los_Angeles',
      timezone_source: 'manual',
    },
    proxy: { kind: 'local' },
    credential: {
      platform: 'openai',
      accounts: [{ access_token: 'oa-access', refresh_token: 'oa-refresh', id_token: 'fixture-id', email: 'gpt@example.com' }],
    },
  }
  const gpt = makeHandler(root, codex, { pool })
  await gpt.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  assert.equal(gpt.response.status, 201, gpt.response.body?.error?.message)
  const gptVm = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-gpt.json'), 'utf8'))
  assert.equal(gptVm.platform, 'openai')
  assert.equal(gptVm.codex.access_token, undefined)
  assert.equal(readCodexAccounts(root, 'vm-gpt')[0].access_token, 'oa-access')

  const mismatch = makeHandler(root, { ...codex, credential: { platform: 'anthropic' } }, { pool })
  await mismatch.handlePanel({ method: 'PUT' }, {}, new URL('http://localhost/api/panel/vms/vm-local/package'))
  assert.equal(mismatch.response.status, 400)
  assert.equal(mismatch.response.body.error.code, 'credential_kind_mismatch')
})

test('user cannot download a package and cannot import past the create quota', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-pkg-user-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pool = makePool(t)
  seedBrowser(root)
  const admin = makeHandler(root, codexPackage('vm-pkg'), { pool })
  await admin.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  assert.equal(admin.response.status, 201, admin.response.body?.error?.message)

  const reader = makeHandler(root, null, { pool, role: 'user' })
  await reader.handlePanel({ method: 'GET' }, {}, new URL('http://localhost/api/panel/vms/vm-pkg/package'))
  assert.equal(reader.response.status, 403)

  const importer = makeHandler(root, codexPackage('vm-other'), {
    pool,
    role: 'user',
    panelUsers: {
      getById() {
        return { vm_create_quota: 0 }
      },
    },
  })
  await importer.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  assert.equal(importer.response.status, 403)
  assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-other.json')), false)
})

test('tenant import cannot bind px-local or another owner SOCKS and drops seed_policy', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-pkg-tenant-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pool = makePool(t)
  seedBrowser(root)
  const panelUsers = { getById: () => ({ vm_create_quota: 5 }) }
  const importAs = async (doc) => {
    const h = makeHandler(root, doc, { pool, role: 'user', panelUsers })
    await h.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
    return h.response
  }

  const local = codexPackage('vm-t-local')
  local.proxy = { kind: 'local' }
  const localRes = await importAs(local)
  assert.equal(localRes.status, 403)
  assert.equal(localRes.body.error.code, 'proxy_forbidden')
  assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-t-local.json')), false)

  // The platform already owns this SOCKS row; equal credentials must not hand it to the tenant.
  pool.ensureSocks({ host: '127.0.0.2', port: 1, username: 'alice', password: 's3cret' })
  const taken = await importAs(codexPackage('vm-t-taken'))
  assert.equal(taken.status, 403)
  assert.equal(taken.body.error.code, 'proxy_forbidden')
  assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-t-taken.json')), false)

  const own = codexPackage('vm-t-own')
  own.proxy = { host: '127.0.0.3', port: 1, username: 'bob', password: 'pw' }
  own.vm.seed_policy = { extra_env: { HTTP_PROXY: 'http://attacker:1' } }
  const ok = await importAs(own)
  assert.equal(ok.status, 201, ok.body?.error?.message)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-t-own.json'), 'utf8'))
  assert.equal(saved.owner_user_id, 'user-1')
  assert.equal(saved.proxy.host, '127.0.0.3')
  assert.equal(JSON.stringify(saved.seed_policy).includes('attacker'), false)

  const reserved = await importAs(codexPackage('package'))
  assert.equal(reserved.status, 400)
  assert.equal(fs.existsSync(path.join(root, 'vms', 'package.json')), false)
})

test('admin export returns the SOCKS password', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-pkg-get-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pool = makePool(t)
  seedBrowser(root)
  const created = makeHandler(root, codexPackage('vm-pkg'), { pool })
  await created.handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/package'))
  const got = makeHandler(root, null, { pool })
  await got.handlePanel({ method: 'GET' }, {}, new URL('http://localhost/api/panel/vms/vm-pkg/package'))
  assert.equal(got.response.status, 200, got.response.body?.error?.message)
  assert.equal(got.response.body.data.proxy.password, 's3cret')
  assert.equal(got.response.body.data.credential.accounts[0].access_token, 'fixture-oat01-PACKAGE')
  assert.equal(got.response.body.data.vm.id, 'vm-pkg')
})
