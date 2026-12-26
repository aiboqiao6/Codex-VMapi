import '../fixtures/kin-computer-test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

test('Claude creation persists a stopped isolated environment and never installs a Codex release', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-create-'))
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.writeFileSync(path.join(root, '.runtime/browser-images.json'), JSON.stringify({schema: 1, images: [{id: 'test-claude', name: 'Test', version: '1', arch: process.arch, network_policy: 2, image: 'sha256:' + 'a'.repeat(64), binary: '/opt/browser/standard/chrome', claude_runtime: 'original-cli-v1'}]}))
  let response
  const handler = createPanelHandler({cfg: {paths: {project: root}}, routingConfig: {},
    requireAuth: req => { req.apiKeyKind = 'master'; req.panelRole = 'admin'; return true },
    json: (_res, status, body) => { response = {status, body} }, readBody: async () => ({platform: 'anthropic', browser: {kernel: 'test-claude'}, start: false}),
    proxyPool: {allocateForVm: () => null, getProxyForVm: () => null},
  })
  try {
    await handler({method: 'POST'}, {}, new URL('http://localhost/api/panel/vms/create'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    const id = response.body.data.vm.id
    const vm = JSON.parse(fs.readFileSync(path.join(root, 'vms', id + '.json')))
    assert.equal(vm.claude_backend, 'original_cli')
    assert.equal(vm.platform, 'anthropic'); assert.equal(vm.status, 'stopped')
    assert.equal(vm.codex_backend, undefined)
    assert.equal(vm.browser_environment.claude_runtime, 'original-cli-v1')
    assert.equal(response.body.data.vm.claude_backend, 'original_cli')
    assert.equal(vm.locale, 'en_US.UTF-8')
  } finally { fs.rmSync(root, {recursive: true, force: true}) }
})
