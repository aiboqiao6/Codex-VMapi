import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

async function request(
  t,
  { role = 'user', accountOwner = 'tenant-a', method = 'POST', action = 'start', body = { method: 'device' } } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'login-route-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify({ id: 'vm-01', owner_user_id: accountOwner }))
  const calls = [],
    response = {}
  const manager = Object.fromEntries(
    ['start', 'status', 'callback', 'cancel'].map((name) => [
      name,
      async (...args) => {
        calls.push({ name, args })
        return { id: 'test-session', status: 'pending' }
      },
    ]),
  )
  const handle = createPanelHandler({
    cfg: { paths: { project: root } },
    codexLoginManager: manager,
    requireAuth(req) {
      Object.assign(req, { apiKeyKind: 'session', panelUser: 'tenant-a', panelUserId: 'tenant-a', panelRole: role })
      return true
    },
    readBody: async () => body,
    json(_res, status, payload) {
      Object.assign(response, { status, payload })
      return true
    },
  })
  await handle({ method }, {}, new URL(`http://localhost/api/panel/vms/vm-01/oauth/login/${action}?id=test-session`))
  return { calls, ...response }
}
test('owned accounts can start and poll official authorization under tenant scope', async (t) => {
  const started = await request(t)
  assert.equal(started.status, 200)
  assert.deepEqual(started.calls[0], { name: 'start', args: ['vm-01', 'device', 'user:tenant-a'] })
  const status = await request(t, { method: 'GET', action: 'status' })
  assert.equal(status.status, 200)
  assert.equal(status.calls[0].name, 'status')
})
test('cross-tenant and read-only roles cannot access login sessions', async (t) => {
  const other = await request(t, { accountOwner: 'tenant-b' })
  assert.equal(other.status, 404)
  assert.deepEqual(other.calls, [])
  const readonly = await request(t, { role: 'super' })
  assert.equal(readonly.status, 403)
  assert.deepEqual(readonly.calls, [])
})
