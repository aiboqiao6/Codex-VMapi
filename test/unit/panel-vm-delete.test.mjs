import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { reloadActiveVm } from '../../src/lib/core/config.mjs'
import { getVm } from '../../src/lib/vm/vm-registry.mjs'
import { readCodexAccounts, writeCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { invalidateReadCache } from '../../src/lib/vm/vm-file.mjs'

function seed(root, id, { active = false } = {}) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({ id, name: id, status: 'stopped', schedulable: false, policy: { maxConcurrency: 2 } }),
  )
  if (active) fs.writeFileSync(path.join(dir, 'active.json'), JSON.stringify({ active_vm: id }))
}

function handler(project) {
  const response = {}
  const cfg = { paths: { project }, vm: { id: 'stale' } }
  const handlePanel = createPanelHandler({
    cfg,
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
    readBody: async () => ({}),
    proxyPool: { unbindVm() {} },
  })
  return { handlePanel, response, cfg }
}

test('fresh deploy can delete its only active VM', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-only-'))
  try {
    seed(root, 'vm-01', { active: true })
    const { handlePanel, response, cfg } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body?.data?.deleted, 'vm-01')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'active.json')), false)
    reloadActiveVm(cfg)
    assert.equal(cfg.vm.id, null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('active VM stays when another slot exists', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-active-'))
  try {
    seed(root, 'vm-01', { active: true })
    seed(root, 'vm-02')
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 409)
    assert.match(response.body?.error?.message, /switch active first/)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), true)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vms', 'active.json'), 'utf8')).active_vm, 'vm-01')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('non-active VM deletes while the active pointer stays', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-other-'))
  try {
    seed(root, 'vm-01', { active: true })
    seed(root, 'vm-02')
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), true)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vms', 'active.json'), 'utf8')).active_vm, 'vm-01')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('startup reconcile does not resurrect a deleted sole active VM', async () => {
  const { openDatabase, closeDatabase } = await import('../../src/lib/db/database.mjs')
  const { initVmDbSync, stopVmWatch, reconcileVms } = await import('../../src/lib/vm/vm-db-sync.mjs')
  const { setVmWriteHook } = await import('../../src/lib/vm/vm-file.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-db-'))
  try {
    openDatabase({ dataDir: path.join(root, 'data') })
    seed(root, 'vm-01', { active: true })
    initVmDbSync(root, { watch: false })
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    const again = reconcileVms(root)
    assert.equal(again.rebuilt, 0)
    assert.equal(again.active, null)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'active.json')), false)
  } finally {
    stopVmWatch()
    setVmWriteHook(null)
    closeDatabase()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('deleting a slot drops cached record and credential entries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-cache-'))
  try {
    seed(root, 'vm-02')
    fs.mkdirSync(path.join(root, 'vms', 'vm-02'), { recursive: true })
    writeCodexAccounts(root, 'vm-02', [{ access_token: 'stay-secret' }])
    const recPath = path.join(root, 'vms', 'vm-02.json')
    const credPath = path.join(root, 'vms', 'vm-02', 'codex-credentials.json')
    assert.equal(getVm(root, 'vm-02').id, 'vm-02')
    assert.equal(readCodexAccounts(root, 'vm-02')[0].access_token, 'stay-secret')
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(invalidateReadCache(recPath), false)
    assert.equal(invalidateReadCache(credPath), false)
    assert.equal(getVm(root, 'vm-02'), null)
    assert.deepEqual(readCodexAccounts(root, 'vm-02'), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('deleting a running native account forces Docker removal and preserves the record on failure', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-native-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const id = 'vm-01'
  const namespace = 'delete-fixture'
  const containerId = 'a'.repeat(64)
  seed(root, id)
  const record = path.join(root, 'vms', id + '.json')
  fs.writeFileSync(record, JSON.stringify({
    id, status: 'running', codex_backend: 'official_native', native_handoff_required: false,
    runtime: { type: 'docker', native_namespace: namespace },
  }))
  const home = path.join(root, 'vms', id)
  fs.mkdirSync(home)
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const calls = path.join(root, 'docker-calls')
  const failFile = path.join(root, 'docker-failure')
  fs.writeFileSync(failFile, '')
  const inspection = JSON.stringify([{
    Id: containerId, State: { Running: true }, Config: { Labels: {
      'vm2api.deployment': namespace, 'vm2api.account': id, 'vm2api.native.role': 'codex-account-v1',
    } },
  }])
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
printf '%s\\n' "$*" >> "$DELETE_FIXTURE_CALLS"
case "$1" in
  inspect) printf '%s\\n' '${inspection}' ;;
  rm) test "$2" = "-f" && test "$3" = "${containerId}" && test ! -e "$DELETE_FIXTURE_FAILURE" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  const env = { PATH: bin + path.delimiter + process.env.PATH, DELETE_FIXTURE_CALLS: calls, DELETE_FIXTURE_FAILURE: failFile }
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  const { handlePanel, response } = handler(root)
  const url = new URL('http://localhost/api/panel/vms/' + id)
  await handlePanel({ method: 'DELETE' }, {}, url)
  assert.equal(response.status, 409)
  assert.equal(response.body.error.code, 'native_container_remove_failed')
  assert.equal(fs.existsSync(record), true)
  assert.equal(fs.existsSync(home), true)

  fs.unlinkSync(failFile)
  await handlePanel({ method: 'DELETE' }, {}, url)
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(fs.existsSync(record), false)
  assert.equal(fs.existsSync(home), false)
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [
    'inspect delete-fixture-01', 'rm -f ' + containerId,
    'inspect delete-fixture-01', 'rm -f ' + containerId,
  ])
})

test('slow home cleanup leaves the event loop responsive and cannot remove a replacement home', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-async-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const id = 'vm-01'
  seed(root, id)
  const home = path.join(root, 'vms', id)
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(home, 'old-browser-profile'), '')
  const originalRm = fs.promises.rm
  const started = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  t.mock.method(fs.promises, 'rm', async (location, options) => {
    started.resolve(location)
    await cleanup.promise
    return originalRm(location, options)
  })
  const { handlePanel, response } = handler(root)
  const url = new URL('http://localhost/api/panel/vms/' + id)
  const deleting = handlePanel({ method: 'DELETE' }, {}, url)
  try {
    const target = await Promise.race([started.promise, deleting.then(() => null)])
    assert.ok(target, 'home cleanup must use asynchronous filesystem operations')
    await nextTurn()
    assert.equal(response.status, undefined)
    assert.equal(getVm(root, id), null)
    assert.equal(fs.existsSync(home), false)
    fs.mkdirSync(home)
    fs.writeFileSync(path.join(home, 'replacement-profile'), '')
  } finally {
    cleanup.resolve()
    await deleting
  }
  assert.equal(response.status, 200)
  assert.equal(fs.existsSync(path.join(home, 'replacement-profile')), true)
})
