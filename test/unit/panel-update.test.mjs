import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

test('panel update is admin-only, opt-in and reports boot and installed versions separately', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'vmapi-panel-'))
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  fs.writeFileSync(path.join(project, 'VERSION'), '1.2.6\n')
  const handler = createPanelHandler({
    cfg: { paths: { project } }, routingConfig: {},
    requireAuth() { return true },
    json(_res, status, payload) { return { status, ...payload } },
    readBody: async () => ({ confirm: false }),
  })
  const call = (method, route, role = 'admin') => handler(
    { method, panelUser: 'tester', panelRole: role }, {}, new URL('http://localhost/api/panel/' + route),
  )
  for (const role of ['user', 'super']) {
    assert.equal((await call('POST', 'update', role)).status, 403)
    assert.equal((await call('GET', 'version', role)).status, 403)
  }
  fs.writeFileSync(path.join(project, 'VERSION'), '1.2.7\n')
  const { data } = await call('GET', 'version')
  assert.equal(data.current, '1.2.6')
  assert.equal(data.installed, '1.2.7')
  assert.equal(data.check_status, 'disabled')
  assert.equal(data.restart_required, true)
  assert.equal((await call('GET', 'me')).data.version, '1.2.6')
  assert.equal((await call('GET', 'changelog')).data.current, '1.2.6')
  assert.equal((await call('POST', 'update')).status, 400)
})
