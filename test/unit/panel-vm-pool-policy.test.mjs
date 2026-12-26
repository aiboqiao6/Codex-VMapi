import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { createRoutingRuntime } from '../../src/lib/admin/routing-runtime.mjs'
import { orderCodexSessionSlots } from '../../src/lib/pool/codex-slot-pool.mjs'
import { getVm } from '../../src/lib/vm/vm-registry.mjs'
import { summarizeVm } from '../../src/lib/vm/vm-registry.mjs'
import { tryAcquireOpenAISlot } from '../../src/lib/pool/openai-account-runtime.mjs'
import { buildDashboard, buildVmDetail, buildVmList } from '../../src/lib/admin/panel-api.mjs'

function tmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kin-pool-policy-'))
}

function seed(root, id, policy = {}) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({ id, name: id, status: 'stopped', schedulable: false, policy }),
  )
}

function policyOf(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, 'vms', `${id}.json`), 'utf8')).policy || {}
}

function handler(project, body, extra = {}) {
  const response = {}
  const handlePanel = createPanelHandler({
    cfg: { paths: { project }, vm: { id: null } },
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
    proxyPool: { unbindVm() {} },
    ...extra,
  })
  return { handlePanel, response }
}

const patchVm = (handlePanel, id = 'vm-01') =>
  handlePanel({ method: 'PATCH' }, {}, new URL(`http://localhost/api/panel/vms/${id}`))

const poolPolicy = (handlePanel) =>
  handlePanel({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/pool-policy'))

test('single-slot Claude scheduling accepts unlimited concurrency and restores inheritance', async (t) => {
  const root = tmpProject()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seed(root, 'vm-01')
  const caps = []
  const runtime = createRoutingRuntime({
    cfg: { paths: { project: root } },
    routingConfig: { tiers: {}, quota: {}, concurrency: {} },
    accountQuota: { setMaxConcurrency: (...args) => caps.push(args), repo: { get: () => null } },
  })
  for (const value of [0, 8, null]) {
    const { handlePanel, response } = handler(root, { max_concurrency: value }, runtime)
    await patchVm(handlePanel)
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
    const policy = policyOf(root, 'vm-01')
    assert.equal(policy.concurrencyOverride, value !== null)
    if (value !== null) assert.equal(policy.maxConcurrency, value)
    assert.equal(caps.at(-1)[1], policy.maxConcurrency)
  }
})

for (const batch of [false, true]) {
  test(`${batch ? 'batch' : 'single-slot'} GPT priority changes actual account order and resets`, async (t) => {
    const root = tmpProject()
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    for (const id of ['vm-01', 'vm-02']) {
      seed(root, id)
      const file = path.join(root, 'vms', `${id}.json`)
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...JSON.parse(fs.readFileSync(file)),
          platform: 'openai',
          family: 'codex',
          status: 'running',
          schedulable: true,
          codex: { has_access: true },
        }),
      )
    }
    for (const level of [9, null]) {
      const body = { schedule_level: level, ...(batch ? { ids: ['vm-02'] } : {}) }
      const { handlePanel, response } = handler(root, body)
      await (batch ? poolPolicy(handlePanel) : patchVm(handlePanel, 'vm-02'))
      assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
      assert.equal(policyOf(root, 'vm-02').weight, level ?? 1)
      if (level) {
        const candidates = ['vm-01', 'vm-02'].map((id) => ({ ...getVm(root, id), has_token: true }))
        const ordered = orderCodexSessionSlots(candidates)
        assert.equal(ordered.ids[0], 'vm-02')
      }
    }
  })
}

test('PATCH weight pins the Codex slot weight', async () => {
  const root = tmpProject()
  try {
    seed(root, 'vm-01')
    const { handlePanel, response } = handler(root, { weight: 7 })
    await patchVm(handlePanel)
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
    assert.equal(policyOf(root, 'vm-01').weight, 7)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('PATCH weight null drops back to the default 1', async () => {
  const root = tmpProject()
  try {
    seed(root, 'vm-01', { weight: 9 })
    const { handlePanel, response } = handler(root, { weight: null })
    await patchVm(handlePanel)
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
    assert.equal(policyOf(root, 'vm-01').weight, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('PATCH weight rejects out-of-range and non-integer values without writing', async () => {
  const root = tmpProject()
  try {
    for (const weight of [0, 101, 2.5, '7']) {
      seed(root, 'vm-01')
      const { handlePanel, response } = handler(root, { weight })
      await patchVm(handlePanel)
      assert.equal(response.status, 400, `weight=${weight}`)
      assert.equal(response.body.error.code, 'invalid_scheduling_value', `weight=${weight}`)
      assert.equal(policyOf(root, 'vm-01').weight, undefined, `weight=${weight}`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pool-policy batches weight and schedule_level over explicit ids', async () => {
  const root = tmpProject()
  try {
    seed(root, 'vm-01')
    seed(root, 'vm-02')
    const { handlePanel, response } = handler(root, {
      ids: ['vm-01', 'vm-02', 'vm-99'],
      weight: 4,
      schedule_level: 3,
    })
    await poolPolicy(handlePanel)
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
    const report = response.body.data
    assert.equal(report.updated, 2)
    assert.deepEqual(report.missing, ['vm-99'])
    assert.deepEqual(report.failed, [])
    assert.deepEqual(report.items.map((item) => [item.id, item.weight, item.schedule_level]).sort(), [
      ['vm-01', 4, 3],
      ['vm-02', 4, 3],
    ])
    assert.equal(policyOf(root, 'vm-01').weight, 4)
    assert.equal(policyOf(root, 'vm-02').priority, 3)
    assert.equal(policyOf(root, 'vm-02').weight, 4)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pool-policy all=true unpins every slot', async () => {
  const root = tmpProject()
  try {
    seed(root, 'vm-01', { weight: 9, priority: 5 })
    seed(root, 'vm-02', { weight: 2, priority: 1 })
    const { handlePanel, response } = handler(root, { all: true, weight: null, schedule_level: 'auto' })
    await poolPolicy(handlePanel)
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
    assert.equal(response.body.data.updated, 2)
    for (const id of ['vm-01', 'vm-02']) {
      assert.equal(policyOf(root, id).weight, 1, id)
      assert.equal(policyOf(root, id).priority, undefined, id)
    }
    assert.deepEqual([...new Set(response.body.data.items.map((item) => item.schedule_level))], ['auto'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pool-policy pushes concurrency pins through the shared scheduling helpers', async () => {
  const root = tmpProject()
  try {
    seed(root, 'vm-01')
    const calls = []
    const { handlePanel, response } = handler(
      root,
      { all: true, max_concurrency: 5 },
      {
        applyVmConcurrency: (...args) => calls.push(['concurrency', ...args]),
        applyVmRpm: (...args) => calls.push(['rpm', ...args]),
        inheritVmScheduling: (...args) => calls.push(['inherit', ...args]),
      },
    )
    await poolPolicy(handlePanel)
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400))
    assert.deepEqual(calls, [['concurrency', 'vm-01', 5, { override: true }]])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pool-policy needs ids or all, and at least one policy field', async () => {
  const root = tmpProject()
  try {
    seed(root, 'vm-01')
    const noTargets = handler(root, { weight: 2 })
    await poolPolicy(noTargets.handlePanel)
    assert.equal(noTargets.response.status, 400)
    assert.match(noTargets.response.body.error.message, /ids or all required/)

    const noFields = handler(root, { all: true })
    await poolPolicy(noFields.handlePanel)
    assert.equal(noFields.response.status, 400)
    assert.match(noFields.response.body.error.message, /weight, schedule_level/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pool-policy rejects an invalid weight and never writes', async () => {
  const root = tmpProject()
  try {
    seed(root, 'vm-01', { weight: 3 })
    const { handlePanel, response } = handler(root, { all: true, weight: 500 })
    await poolPolicy(handlePanel)
    assert.equal(response.status, 400)
    assert.equal(response.body.error.code, 'invalid_weight')
    assert.equal(policyOf(root, 'vm-01').weight, 3)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('GPT rejects unlimited concurrency before changing other fields', async (t) => {
  const root = tmpProject()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seed(root, 'vm-01', { weight: 3 })
  const file = path.join(root, 'vms/vm-01.json')
  fs.writeFileSync(file, JSON.stringify({ ...getVm(root, 'vm-01'), platform: 'openai', family: 'codex' }))
  const before = fs.readFileSync(file, 'utf8')
  for (const batch of [false, true]) {
    const { handlePanel, response } = handler(root, {
      max_concurrency: 0,
      weight: 9,
      ...(batch ? { ids: ['vm-01'] } : {}),
    })
    await (batch ? poolPolicy(handlePanel) : patchVm(handlePanel))
    if (batch) {
      assert.equal(response.status, 200)
      assert.equal(response.body.data.updated, 0)
      assert.equal(response.body.data.failed[0].id, 'vm-01')
    } else {
      assert.equal(response.status, 400)
    }
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  }
})

test('GPT explicit weight takes precedence over level in both APIs', async (t) => {
  const root = tmpProject()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seed(root, 'vm-01')
  const file = path.join(root, 'vms/vm-01.json')
  fs.writeFileSync(file, JSON.stringify({ ...getVm(root, 'vm-01'), platform: 'openai', family: 'codex' }))
  for (const batch of [false, true]) {
    const { handlePanel, response } = handler(root, {
      schedule_level: 9,
      weight: 4,
      ...(batch ? { ids: ['vm-01'] } : {}),
    })
    await (batch ? poolPolicy(handlePanel) : patchVm(handlePanel))
    assert.equal(response.status, 200)
    assert.equal(policyOf(root, 'vm-01').priority, 9)
    assert.equal(policyOf(root, 'vm-01').weight, 4)
  }
})

test('batch Claude unlimited concurrency updates the runtime', async (t) => {
  const root = tmpProject()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seed(root, 'vm-01')
  const calls = []
  const runtime = createRoutingRuntime({
    cfg: { paths: { project: root } },
    accountQuota: { setMaxConcurrency: (...args) => calls.push(args) },
  })
  const { handlePanel, response } = handler(root, { ids: ['vm-01'], max_concurrency: 0 }, runtime)
  await poolPolicy(handlePanel)
  assert.equal(response.body.data.updated, 1)
  assert.equal(policyOf(root, 'vm-01').maxConcurrency, 0)
  assert.equal(calls.at(-1)[1], 0)
})

for (const batch of [false, true]) {
  test(`${batch ? 'batch' : 'single-slot'} GPT caps apply to live admission and restore global policy`, async (t) => {
    const root = tmpProject()
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    seed(root, 'vm-01')
    const file = path.join(root, 'vms/vm-01.json')
    fs.writeFileSync(file, JSON.stringify({ ...getVm(root, 'vm-01'), platform: 'openai', family: 'codex' }))
    const runtime = createRoutingRuntime({
      cfg: { paths: { project: root } },
      routingConfig: { codex: { quota: { max_concurrency: 2, max_rpm: 10, max_sessions: 3 } } },
    })
    for (const value of [8, null]) {
      const { handlePanel, response } = handler(
        root,
        {
          max_concurrency: value,
          max_rpm: value === null ? null : 30,
          max_sessions: value === null ? null : 4,
          ...(batch ? { ids: ['vm-01'] } : {}),
        },
        runtime,
      )
      await (batch ? poolPolicy(handlePanel) : patchVm(handlePanel))
      assert.equal(response.status, 200)
      if (batch) assert.equal(response.body.data.updated, 1)
      const policy = policyOf(root, 'vm-01')
      assert.equal(policy.maxConcurrency, value ?? 2)
      assert.equal(policy.maxRpm, value === null ? 10 : 30)
      assert.equal(policy.maxSessions, value === null ? 3 : 4)
      assert.equal(policy.concurrencyOverride, value !== null)
      assert.equal(policy.rpmOverride, value !== null)
      assert.equal(policy.sessionsOverride, value !== null)
      const detail = await buildVmDetail({
        cfg: { paths: { project: root } },
        id: 'vm-01',
        routingConfig: { codex: { quota: { max_concurrency: 2, max_rpm: 10, max_sessions: 3 } } },
      })
      assert.equal(detail.data.vm.max_concurrency, value ?? 2)
      assert.equal(detail.data.vm.concurrency_override, value !== null)
      assert.equal(detail.data.vm.scheduling_inherited.max_concurrency, 2)
      const cap = summarizeVm(getVm(root, 'vm-01')).max_concurrency
      const leases = []
      const runtimeId = `${root}-${value}`
      try {
        for (let n = 0; n < cap; n++) {
          const lease = tryAcquireOpenAISlot(runtimeId, { concurrency: cap })
          assert.ok(lease)
          leases.push(lease)
        }
        assert.equal(tryAcquireOpenAISlot(runtimeId, { concurrency: cap }), null)
      } finally {
        leases.forEach((lease) => lease.release())
      }
    }
  })
}

for (const codex of [false, true]) {
  test(`${codex ? 'GPT' : 'Claude'} list and dashboard retain concurrency pins`, async (t) => {
    const root = tmpProject()
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    seed(root, 'vm-01', { maxConcurrency: codex ? 8 : 0, concurrencyOverride: true })
    if (codex) {
      const file = path.join(root, 'vms/vm-01.json')
      fs.writeFileSync(file, JSON.stringify({ ...getVm(root, 'vm-01'), platform: 'openai', family: 'codex' }))
    }
    const context = {
      cfg: { paths: { project: root }, rewrite: { enabled: false } },
      routingConfig: {}, stats: {}, stickyRouter: { stats: () => ({ active_sessions: 0 }) },
      accountQuota: { config: {}, snapshot: () => ({ accounts: [] }) },
    }
    const listed = await buildVmList(context)
    const dashboard = await buildDashboard(context)
    for (const vm of [listed.data.items[0], dashboard.data.vms[0]]) {
      assert.equal(vm.max_concurrency, codex ? 8 : 0)
      assert.equal(vm.concurrency_override, true)
      assert.ok(vm.scheduling_inherited.max_concurrency >= 1)
    }
  })
}
