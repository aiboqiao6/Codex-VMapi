import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { authorizePanelRoute, viewsForRole, hasCapability, canViewPage } from '../../src/lib/admin/panel-acl.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

const serverSrc = [
  fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/lib/admin/panel-routes.mjs'),
    'utf8',
  ),
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/server.mjs'), 'utf8'),
].join('\n')

test('retired BPS stays unavailable and the schedule route enforces tenant ownership', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bps-panel-'))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(path.join(root, 'vms/vm-bps.json'), JSON.stringify({ id: 'vm-bps', owner_user_id: 'owner-a' }))
  try {
    for (const [role, owner, status] of [
      ['user', 'owner-b', 404],
      ['super', 'owner-a', 403],
      ['managed', 'owner-a', 403],
      ['user', 'owner-a', 200],
    ]) {
      let actual
      const handle = createPanelHandler({
        cfg: { paths: { project: root } },
        vmTestSchedule: { get: () => ({ enabled: false }) },
        requireAuth(req) {
          if (role === 'managed') req.apiKeyKind = 'managed'
          else {
            req.panelUser = 'fixture'
            req.panelRole = role
            req.panelUserId = owner
          }
          return true
        },
        json(_res, code, body) {
          actual = { code, body }
        },
      })
      await handle({ method: 'GET' }, {}, new URL('http://localhost/api/panel/vms/vm-bps/bps'))
      assert.equal(actual.code, role === 'user' ? 404 : 403, role + owner + ' BPS')
      actual = undefined
      await handle({ method: 'GET' }, {}, new URL('http://localhost/api/panel/vms/vm-bps/test-schedule'))
      assert.equal(actual.code, status, role + owner)
      if (status === 200) assert.equal(actual.body.data.schedule.enabled, false)
    }
    for (const [method, suffix] of [
      ['GET', ''],
      ['PUT', ''],
      ['PUT', '/credential'],
      ['POST', '/login/start'],
      ['POST', '/login/cancel'],
    ]) {
      const url = '/api/panel/vms/vm-bps/bps' + suffix
      assert.equal(authorizePanelRoute(method, url, 'user').ok, true)
      assert.equal(authorizePanelRoute(method, url, 'super').ok, false)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('user sees the supported account, proxy, key, log and statistics pages', () => {
  assert.deepEqual(viewsForRole('user'), ['vm', 'proxies', 'keys', 'logs', 'statistics'])
  assert.deepEqual(viewsForRole('super'), ['overview', 'cluster', 'logs', 'statistics', 'vm'])
  assert.equal(canViewPage('admin', 'statistics'), true)
  assert.equal(canViewPage('user', 'vm'), true)
  assert.equal(canViewPage('user', 'overview'), false)
  assert.equal(canViewPage('super', 'vm'), true)
  assert.equal(canViewPage('admin', 'users'), true)
  assert.equal(canViewPage('admin', 'api'), false)
  assert.equal(canViewPage('admin', 'system'), false)
  assert.equal(canViewPage('user', 'api'), false)
  for (const page of ['import', 'api', 'specs', 'models', 'database']) {
    assert.equal(canViewPage('admin', page), false, page)
  }
  assert.equal(canViewPage('super', 'database'), false)
  assert.equal(canViewPage('user', 'database'), false)
  assert.equal(hasCapability('super', 'vm.schedule'), true)
  assert.equal(hasCapability('user', 'vm.schedule'), true)
})

test('user can manage owned vm/proxy/key surfaces and nothing else', () => {
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01', 'user').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/create', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/create-options', 'user').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/schedulable', 'user').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/import', 'user').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/package', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/package', 'user').ok, false)
  assert.equal(authorizePanelRoute('PUT', '/api/panel/vms/vm-01/package', 'user').ok, false)
  assert.equal(authorizePanelRoute('DELETE', '/api/panel/vms/vm-01', 'user').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/proxies', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/api-keys', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/api-keys/key_a/stats', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/request-logs', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/dashboard', 'user').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/usage', 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/official-cc-bootstrap', 'user').ok, false)
  assert.equal(authorizePanelRoute('PATCH', '/api/panel/vms/vm-01/owner', 'user').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/users', 'user').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/database/metrics', 'user').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/version', 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/update', 'user').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/diagnose', 'user').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/recover', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/recover', 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/recover', 'super').ok, false)
})

test('user can manage OpenAI/key quotas; removed Claude credit routes stay denied', () => {
  const allowed = [
    '/api/panel/vms/vm-01/openai-quota/refresh',
    '/api/panel/vms/vm-01/openai-quota/reset',
    '/api/panel/api-keys/key_a/reset-quota',
  ]
  for (const p of allowed) {
    assert.equal(authorizePanelRoute('POST', p, 'user').ok, true, `user POST ${p}`)
    assert.equal(authorizePanelRoute('GET', p, 'user').ok, false, `user GET ${p}`)
    assert.equal(authorizePanelRoute('POST', p, 'super').ok, false, `super POST ${p}`)
  }
  assert.equal(authorizePanelRoute('POST', '/api/panel/api-keys/key_a/reset', 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/claude-reset/query', 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/claude-reset/other', 'user').ok, false)
})

test('user can rotate owned api keys; super cannot', () => {
  const p = '/api/panel/api-keys/key_a/rotate'
  assert.equal(authorizePanelRoute('POST', p, 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', p, 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', p, 'super').ok, false)
})

test('usage-logs and statistics are read-only for user and super', () => {
  const paths = [
    '/api/panel/usage-logs',
    '/api/panel/usage-logs/summary',
    '/api/panel/usage-logs/filter-options',
    '/api/panel/usage-logs/session-suggestions',
    '/api/panel/usage-logs/active-sessions',
    '/api/panel/usage-logs/overview',
    '/api/panel/statistics',
    '/api/panel/statistics/leaderboard',
  ]
  for (const role of ['user', 'super']) {
    for (const p of paths) {
      assert.equal(authorizePanelRoute('GET', p, role).ok, true, `${role} GET ${p}`)
      assert.equal(authorizePanelRoute('POST', p, role).ok, false, `${role} POST ${p}`)
    }
    assert.equal(authorizePanelRoute('GET', '/api/panel/usage-logs/other', role).ok, false)
  }
})

test('super can schedule VMs but cannot touch credentials or delete', () => {
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01', 'super').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/schedulable', 'super').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/cooldown/clear', 'super').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/circuit/reset', 'super').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/import', 'super').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/package', 'super').ok, false)
  assert.equal(authorizePanelRoute('PUT', '/api/panel/vms/vm-01/package', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/package', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/oauth/refresh', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/oauth/generate-auth-url', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/oauth/exchange-code', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/vm-01/oauth/to-setup-token', 'super').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/oauth/credential', 'super').ok, false)
  assert.equal(authorizePanelRoute('PUT', '/api/panel/vms/vm-01/oauth/credential', 'super').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/oauth/credential', 'user').ok, false)
  assert.equal(authorizePanelRoute('DELETE', '/api/panel/vms/vm-01', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/create', 'super').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/create-options', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/users', 'super').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/database/metrics', 'super').ok, false)
  assert.equal(authorizePanelRoute('GET', '/api/panel/version', 'super').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/update', 'super').ok, false)
})

test('user can manage owned vm test schedules; default template write is admin-only', () => {
  assert.equal(authorizePanelRoute('GET', '/api/panel/vms/vm-01/test-schedule', 'user').ok, true)
  assert.equal(authorizePanelRoute('PUT', '/api/panel/vms/vm-01/test-schedule', 'user').ok, true)
  assert.equal(authorizePanelRoute('DELETE', '/api/panel/vms/vm-01/test-schedule', 'user').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/test-schedule/default', 'user').ok, true)
  assert.equal(authorizePanelRoute('PUT', '/api/panel/test-schedule/default', 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/test-schedule/sync', 'user').ok, true)
  assert.equal(authorizePanelRoute('PUT', '/api/panel/test-schedule/default', 'admin').ok, true)
})

test('admin is unrestricted', () => {
  assert.equal(authorizePanelRoute('DELETE', '/api/panel/vms/vm-01', 'admin').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/users', 'admin').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/vms/import', 'admin').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/database/metrics', 'admin').ok, true)
  assert.equal(authorizePanelRoute('GET', '/api/panel/version', 'admin').ok, true)
  assert.equal(authorizePanelRoute('POST', '/api/panel/update', 'admin').ok, true)
})

test('user and super can GET/PUT onboarding; POST is admin-only', () => {
  for (const role of ['user', 'super', 'admin']) {
    assert.equal(authorizePanelRoute('GET', '/api/panel/onboarding', role).ok, true, `${role} GET`)
    assert.equal(authorizePanelRoute('PUT', '/api/panel/onboarding', role).ok, true, `${role} PUT`)
  }
  assert.equal(authorizePanelRoute('POST', '/api/panel/onboarding', 'user').ok, false)
  assert.equal(authorizePanelRoute('POST', '/api/panel/onboarding', 'super').ok, false)
  assert.equal(authorizePanelRoute('DELETE', '/api/panel/onboarding', 'user').ok, false)
})

test('onboarding profile writes are admin-only', async () => {
  const { Readable } = await import('node:stream')
  const { readBody } = await import('../../src/lib/http/respond.mjs')
  for (const role of ['user', 'super']) {
    let routingWrites = 0
    const response = {}
    const handlePanel = createPanelHandler({
      cfg: { paths: {} },
      readBody,
      persistRoutingPatch() {
        routingWrites += 1
        return {}
      },
      requireAuth(req) {
        req.panelUser = 'alice'
        req.panelRole = role
        return true
      },
      json(_res, status, body) {
        response.status = status
        response.body = body
      },
    })
    const req = Readable.from([Buffer.from(JSON.stringify({ action: 'profile', mode: 'personal' }))])
    req.method = 'PUT'
    await handlePanel(req, {}, new URL('http://localhost/api/panel/onboarding'))
    assert.equal(response.status, 403, role)
    assert.equal(response.body.error.code, 'forbidden', role)
    assert.equal(routingWrites, 0, role)
  }
})

test('managed keys cannot bypass admin role checks through models refresh', async () => {
  let authCalls = 0
  const response = {}
  const handlePanel = createPanelHandler({
    cfg: {},
    requireAuth(req) {
      authCalls += 1
      req.apiKeyKind = 'managed'
      return true
    },
    json(_res, status, body) {
      response.status = status
      response.body = body
    },
  })

  const handled = await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/admin/models/refresh'))
  assert.equal(authCalls, 1)
  assert.equal(handled, true)
  assert.equal(response.status, 403)
  assert.equal(response.body.error.code, 'forbidden')
})

test('admin models refresh stays delegated to the server route', async () => {
  let authCalls = 0
  const handlePanel = createPanelHandler({
    cfg: {},
    requireAuth(req) {
      authCalls += 1
      req.apiKeyKind = 'master'
      req.panelRole = 'admin'
      return true
    },
    json() {
      assert.fail('delegated admin refresh must not respond in the panel handler')
    },
  })

  const handled = await handlePanel({ method: 'POST' }, {}, new URL('http://localhost/admin/models/refresh'))
  assert.equal(authCalls, 1)
  assert.equal(handled, false)
})

test('ACL schedule POSTs have matching server handlers', () => {
  assert.match(serverSrc, /clearVmCooldown/)
  assert.match(serverSrc, /cooldown\\\/clear/)
  assert.match(serverSrc, /\/schedulable\$/)
})

test('removed and consolidated pages no longer appear in the admin view catalog', () => {
  for (const view of ['import', 'api', 'specs', 'models', 'database']) assert.equal(canViewPage('admin', view), false)
  assert.equal(canViewPage('admin', 'vm'), true)
})
