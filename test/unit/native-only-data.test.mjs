import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-only-data-'))
process.env.KIN_DATA_DIR = path.join(root, 'data')
process.env.VM2API_HOST_ROOT = root
const { openDatabase, closeDatabase } = await import('../../src/lib/db/database.mjs')
openDatabase({ dataDir: process.env.KIN_DATA_DIR })
test.after(() => { closeDatabase(); fs.rmSync(root, { recursive: true, force: true }) })
const { syncCodexCatalog } = await import('../../src/lib/admin/vm-test-chat.mjs')
const { queryOpenaiQuota } = await import('../../src/lib/oauth/openai-quota.mjs')
const { summarizeVm } = await import('../../src/lib/vm/vm-registry.mjs')
const { collectLivePanelCredentials } = await import('../../src/lib/admin/panel-live-credentials.mjs')
function account(id, native = true) {
  const vm = { id, platform: 'openai', family: 'codex', status: 'stopped',
    ...(native ? { codex_backend: 'official_native' } : {}), codex: { email: 'stale@invalid.test' } }
  fs.mkdirSync(path.join(root, 'vms', id), { recursive: true })
  fs.writeFileSync(path.join(root, 'vms', id + '.json'), JSON.stringify(vm))
  return vm
}

test('native catalog reads the client without a registry probe or direct HTTP fallback', async (t) => {
  const vm = account('vm-native')
  const network = []
  for (const module of [http, https]) t.mock.method(module, 'request', () => {
    network.push('direct HTTP')
    throw new Error('unexpected gateway network request')
  })
  const calls = []
  const result = await syncCodexCatalog({ projectRoot: root, vmId: vm.id,
    nativeCall: async ({ operation }) => {
      calls.push(operation)
      return { models: [{ slug: 'gpt-6.1-sol', display_name: 'Official model' }] }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, ['models_read'])
  assert.deepEqual(network, [])
})

test('host edition refuses a legacy account instead of probing upstream for its quota', async () => {
  const vm = account('vm-legacy', false)
  let requests = 0
  const result = await queryOpenaiQuota({ projectRoot: root, vmId: vm.id,
    fetchImpl: async () => { requests++; throw new Error('must not fetch') },
  })
  assert.equal(result.error, 'official_client_required')
  assert.equal(requests, 0)
})

test('account labels, expiry and refresh time come from official auth.json', async () => {
  const vm = account('vm-profile')
  const payload = (value) => 'fake.' + Buffer.from(JSON.stringify(value)).toString('base64url') + '.fake'
  const home = path.join(root, 'vms', vm.id, 'codex-native-home')
  fs.mkdirSync(home)
  const expiresAt = 1900000000
  const lastRefresh = '2026-11-04T10:00:00Z'
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ last_refresh: lastRefresh, tokens: {
    account_id: 'official-account', refresh_token: 'fake-refresh',
    access_token: payload({ exp: expiresAt }),
    id_token: payload({ email: 'official@invalid.test',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }),
  } }))
  const summary = summarizeVm(vm, root)
  assert.equal(summary.email, 'official@invalid.test')
  assert.equal(summary.org_uuid, 'official-account')
  assert.equal(summary.expires_at, expiresAt)
  assert.equal(summary.refreshed_at, lastRefresh)
  assert.equal(summary.plan_type, 'plus')
  const live = await collectLivePanelCredentials(root, [summary], { cacheMs: 0 })
  assert.equal(live.get(vm.id)?.source, 'official-auth-json')
  assert.equal(live.get(vm.id)?.expires_at, expiresAt * 1000)
})
