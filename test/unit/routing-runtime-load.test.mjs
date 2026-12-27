import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { createRoutingRuntime } from '../../src/lib/admin/routing-runtime.mjs'

function runtimeFor(file) {
  return createRoutingRuntime({ routingConfigPath: file })
}

test('loadRoutingConfig fails when routing.json is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-routing-runtime-missing-'))
  try {
    assert.throws(() => runtimeFor(path.join(root, 'routing.json')).loadRoutingConfig(), /Routing config .*not found/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('loadRoutingConfig fails when routing.json is invalid', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-routing-runtime-invalid-'))
  const file = path.join(root, 'routing.json')
  try {
    fs.writeFileSync(file, '{invalid')
    assert.throws(() => runtimeFor(file).loadRoutingConfig(), /Routing config .*invalid JSON/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('applyVmSessionSlots updates only native admission policy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-routing-session-slots-'))
  const vms = path.join(root, 'vms')
  const file = path.join(vms, 'vm-01.json')
  fs.mkdirSync(vms, { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ id: 'vm-01', policy: { maxConcurrency: 8, maxRpm: 60 } }))
  try {
    const runtime = createRoutingRuntime({ cfg: { paths: { project: root } } })
    runtime.applyVmSessionSlots('vm-01', 4, { override: true })
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.policy.sessionSlots, 4)
    assert.equal(saved.policy.sessionSlotsOverride, true)
    assert.equal(saved.policy.maxConcurrency, 8)
    assert.equal(saved.policy.maxRpm, 60)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('OpenAI legacy migration preserves effective pins and resumes before canonical routing commit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-openai-migration-'))
  const vms = path.join(root, 'vms')
  const routingFile = path.join(root, 'routing.json')
  fs.mkdirSync(vms, { recursive: true })
  const legacy = { concurrency: {}, tiers: {}, codex: { enabled: true } }
  const records = [
    {
      id: 'vm-pinned',
      platform: 'openai',
      family: 'codex',
      policy: { maxConcurrency: 1, maxRpm: 37, maxSessions: 999 },
      codex: { extra: { codex_5h_used_percent: 45 } },
      schedulable: false,
      schedule_disabled_reason: 'operator',
    },
    {
      id: 'vm-default',
      platform: 'openai',
      family: 'codex',
      policy: { maxConcurrency: 0, maxRpm: null, maxSessions: '' },
    },
    { id: 'vm-claude', platform: 'anthropic', policy: { maxConcurrency: 8, maxSessions: 999 } },
  ]
  for (const vm of records) fs.writeFileSync(path.join(vms, `${vm.id}.json`), JSON.stringify(vm))
  const read = (id) => JSON.parse(fs.readFileSync(path.join(vms, `${id}.json`), 'utf8'))
  const runtime = () => createRoutingRuntime({ cfg: { paths: { project: root } }, routingConfigPath: routingFile })
  try {
    fs.writeFileSync(routingFile, JSON.stringify(legacy))
    runtime().loadRoutingConfig()
    const pinned = read('vm-pinned')
    assert.deepEqual(pinned.policy, {
      maxConcurrency: 1,
      maxRpm: 37,
      maxSessions: 999,
      concurrencyOverride: true,
      rpmOverride: true,
      sessionsOverride: true,
    })
    assert.equal(pinned.schedulable, false)
    assert.equal(pinned.schedule_disabled_reason, 'operator')
    assert.deepEqual(pinned.codex, records[0].codex)
    assert.deepEqual(read('vm-default').policy, {
      maxConcurrency: 2,
      maxRpm: 0,
      maxSessions: 0,
      concurrencyOverride: false,
      rpmOverride: false,
      sessionsOverride: false,
    })
    assert.deepEqual(read('vm-claude'), records[2])
    const snapshot = records.map((vm) => fs.readFileSync(path.join(vms, `${vm.id}.json`), 'utf8'))
    // Simulate interruption after VM writes but before the routing migration marker.
    fs.writeFileSync(routingFile, JSON.stringify(legacy))
    runtime().loadRoutingConfig()
    assert.deepEqual(
      records.map((vm) => fs.readFileSync(path.join(vms, `${vm.id}.json`), 'utf8')),
      snapshot,
    )
    const canonical = JSON.parse(fs.readFileSync(routingFile, 'utf8'))
    assert.equal(canonical.codex.quota.max_concurrency, 2)
    runtime().loadRoutingConfig()
    assert.deepEqual(
      records.map((vm) => fs.readFileSync(path.join(vms, `${vm.id}.json`), 'utf8')),
      snapshot,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('shipped routing.json loads as canonical without the OpenAI legacy rewrite', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-shipped-routing-'))
  const routingFile = path.join(root, 'routing.json')
  const shipped = fs.readFileSync(new URL('../../src/config/routing.json', import.meta.url), 'utf8')
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  fs.writeFileSync(routingFile, shipped)
  try {
    const doc = createRoutingRuntime({
      cfg: { paths: { project: root } },
      routingConfigPath: routingFile,
    }).loadRoutingConfig()
    assert.equal(doc.codex.enabled, true)
    assert.equal(doc.codex.protocols['openai.responses'].mode, 'native')
    // A duplicate top-level key would drop codex.quota and make the shipped file look legacy.
    assert.equal(fs.readFileSync(routingFile, 'utf8'), shipped)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('OpenAI per-slot limit writes never invoke the Claude quota holder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-openai-isolation-'))
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  const file = path.join(root, 'vms', 'vm-openai.json')
  fs.writeFileSync(file, JSON.stringify({ id: 'vm-openai', platform: 'openai', family: 'codex', policy: {} }))
  try {
    const runtime = createRoutingRuntime({ cfg: { paths: { project: root } } })
    runtime.applyVmConcurrency('vm-openai', 3)
    runtime.applyVmRpm('vm-openai', 37)
    runtime.applyVmMaxSessions('vm-openai', 4)
    const vm = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(vm.policy, {
      maxConcurrency: 3,
      concurrencyOverride: true,
      maxRpm: 37,
      rpmOverride: true,
      maxSessions: 4,
      sessionsOverride: true,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function persistHarness(root, routingFile, routingConfig) {
  return createRoutingRuntime({
    cfg: { paths: { project: root } },
    routingConfigPath: routingFile,
    routingConfig,
    stickyRouter: { reloadConfig() {} },
    accountQuota: {
      setMaxConcurrency() {},
      setMaxRpm() {},
      reloadConfig() {},
      applyTierConcurrency() {},
      applyTierRpm() {},
      repo: { get: () => null },
    },
    requestLog: { setConfig() {} },
  })
}

test('loadRoutingConfig normalizes a missing or invalid vm section', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-routing-vm-load-'))
  const file = path.join(root, 'routing.json')
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        codex: { quota: { max_concurrency: 2 } },
        vm: { memory: 'invalid', vcpus: 99, allow_tcg: 'yes' },
      }),
    )
    const doc = runtimeFor(file).loadRoutingConfig()
    assert.equal(doc.vm.memory, '512m')
    assert.equal(doc.vm.vcpus, 2)
    assert.equal(doc.vm.default_runtime, 'docker')
    assert.equal(doc.vm.allow_tcg, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('persistRoutingPatch merges a valid vm patch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-routing-vm-persist-'))
  const routingFile = path.join(root, 'routing.json')
  const routingConfig = { concurrency: {}, tiers: {}, vm: { memory: '1g', vcpus: 2 } }
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(routingFile, JSON.stringify(routingConfig))
  try {
    const runtime = persistHarness(root, routingFile, routingConfig)
    runtime.persistRoutingPatch({ vm: { memory: '4g', vcpus: 4, smbios: { product: 'Precision 5860' } } })
    const saved = JSON.parse(fs.readFileSync(routingFile, 'utf8'))
    assert.equal(saved.vm.memory, '4g')
    assert.equal(saved.vm.vcpus, 4)
    assert.equal(saved.vm.smbios.product, 'Precision 5860')
    assert.equal(saved.vm.smbios.manufacturer, 'Dell Inc.')
    assert.equal(saved.vm.allow_tcg, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('PUT /api/panel/routing rejects an invalid vm patch before persist', async () => {
  const response = {}
  const handlePanel = createPanelHandler({
    cfg: { paths: { project: os.tmpdir() }, limits: { max_body_bytes: 4096 } },
    routingConfig: {},
    stickyRouter: { stats: () => ({}) },
    persistRoutingPatch() {
      throw new Error('must not persist invalid vm')
    },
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
    readBody: async () => ({ vm: { memory: 'invalid' } }),
  })
  await handlePanel({ method: 'PUT' }, {}, new URL('http://localhost/api/panel/routing'))
  assert.equal(response.status, 400)
  assert.equal(response.body?.error?.code, 'invalid_vm_config')
  assert.match(response.body?.error?.message, /memory/)
})

test('current settings round-trip edited fields while preserving untouched client gates and prompts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-roundtrip-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'routing.json')
  const config = { codex: { clients: { official_codex: 'reject', openai_compatible: 'allow' },
    account_testing: { enabled: true, prompt: 'keep this', error_retry_minutes: 90 } } }
  fs.writeFileSync(file, JSON.stringify(config))
  const runtime = persistHarness(root, file, config)
  runtime.persistRoutingPatch({ system_prompt: { enabled: true, text: 'Append' }, failover: { max_total_attempts: 4 },
    codex: { clients: { openai_compatible: 'reject' }, account_testing: { enabled: false } } })
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.codex.clients.official_codex, 'reject')
  assert.equal(saved.codex.clients.openai_compatible, 'reject')
  assert.equal(saved.codex.account_testing.prompt, 'keep this')
  assert.equal(saved.codex.account_testing.error_retry_minutes, 90)
  assert.deepEqual(saved.system_prompt, { enabled: true, text: 'Append' })
  assert.equal(saved.failover.max_total_attempts, 4)
  const before = fs.readFileSync(file, 'utf8')
  assert.throws(() => runtime.persistRoutingPatch({ system_prompt: { enabled: 'yes' } }), TypeError)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('PUT settings rejects invalid request budgets and retired automatic-judge fields before persistence', async () => {
  for (const patch of [{ failover: { max_total_attempts: 0 } }, { system_prompt: { enabled: 'yes' } },
    { codex: { account_testing: { judge_model: 'retired' } } }, { logging: { retain_days: null } }]) {
    const response = {}
    const handle = createPanelHandler({
      cfg: { paths: { project: os.tmpdir() }, limits: { max_body_bytes: 100000 } },
      routingConfig: {}, stickyRouter: { stats: () => ({}) },
      persistRoutingPatch() { throw new Error('must not persist invalid settings') },
      requireAuth(req) { req.apiKeyKind = 'master'; req.panelRole = 'admin'; return true },
      json(_res, status, payload) { response.status = status; response.body = payload; return true },
      readBody: async () => patch,
    })
    await handle({ method: 'PUT' }, {}, new URL('http://localhost/api/panel/routing'))
    assert.equal(response.status, 400)
  }
})

test('persistRoutingPatch round-trips websocket gates and analytics', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-routing-ws-persist-'))
  const routingFile = path.join(root, 'routing.json')
  const routingConfig = { concurrency: {}, tiers: {}, codex: { enabled: true } }
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(routingFile, JSON.stringify(routingConfig))
  try {
    const runtime = persistHarness(root, routingFile, routingConfig)
    runtime.persistRoutingPatch({
      websocket: { enabled: false },
      codex: {
        websocket: { enabled: false },
        upstream_transport: 'http',
        user_agent: 'codex_cli_rs/9.9.9 (linux x86_64)',
        client_features: { enabled: true },
        analytics: { enabled: true },
      },
    })
    const saved = JSON.parse(fs.readFileSync(routingFile, 'utf8'))
    assert.equal(saved.websocket.enabled, false)
    assert.equal(saved.codex.websocket.enabled, false)
    assert.equal(saved.codex.upstream_transport, 'http')
    assert.equal(saved.codex.user_agent, 'codex_cli_rs/9.9.9 (linux x86_64)')
    assert.equal(saved.codex.client_features.enabled, true)
    assert.equal(saved.codex.analytics.enabled, true)
    const loaded = runtimeFor(routingFile).loadRoutingConfig()
    assert.equal(loaded.websocket.enabled, false)
    assert.equal(loaded.codex.analytics.enabled, true)
    assert.equal(loaded.codex.upstream_transport, 'http')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('persistRoutingPatch replaces codex.model_mappings with the full table the panel sends', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-routing-mappings-'))
  const routingFile = path.join(root, 'routing.json')
  const routingConfig = {
    concurrency: {},
    tiers: {},
    codex: { model_mappings: { 'codex-auto-review': 'gpt-6-sol', 'my-fast': 'gpt-6-luna' } },
  }
  fs.writeFileSync(routingFile, JSON.stringify(routingConfig))
  try {
    const runtime = persistHarness(root, routingFile, routingConfig)
    runtime.persistRoutingPatch({
      codex: { model_mappings: { 'codex-auto-review': 'gpt-5.5', 'my-fast': 'gpt-6-luna', other: 'gpt-6-sol' } },
    })
    let saved = JSON.parse(fs.readFileSync(routingFile, 'utf8'))
    assert.deepEqual(saved.codex.model_mappings, {
      'codex-auto-review': 'gpt-5.5',
      'my-fast': 'gpt-6-luna',
      other: 'gpt-6-sol',
    })
    // Restoring the default removes the key; the default target comes back on normalize.
    runtime.persistRoutingPatch({ codex: { model_mappings: { 'my-fast': 'gpt-6-luna' } } })
    saved = JSON.parse(fs.readFileSync(routingFile, 'utf8'))
    assert.deepEqual(saved.codex.model_mappings, { 'codex-auto-review': 'gpt-6-luna', 'my-fast': 'gpt-6-luna' })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('quota protection persists partial edits without changing concurrency or weekly caps', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-settings-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'routing.json')
  const config = { concurrency: {}, tiers: {}, codex: { quota: { max_concurrency: 4, limit_7d: 0.9 } } }
  fs.writeFileSync(file, JSON.stringify(config))
  const runtime = persistHarness(root, file, config)
  runtime.persistRoutingPatch({ codex: { quota: { reset_protection_enabled: false, login_protection_minutes: 15 } } })
  const quota = runtimeFor(file).loadRoutingConfig().codex.quota
  assert.equal(quota.reset_protection_enabled, false)
  assert.equal(quota.login_protection_minutes, 15)
  assert.equal(quota.max_concurrency, 4)
  assert.equal(quota.limit_7d, 0.9)
  const saved = fs.readFileSync(file, 'utf8')
  assert.throws(() => runtime.persistRoutingPatch({ codex: { quota: { reset_threshold_percent: 105 } } }))
  assert.equal(fs.readFileSync(file, 'utf8'), saved)
})
