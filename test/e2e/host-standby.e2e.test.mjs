import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { startGateway, api } from '../harness.mjs'

test('original console host standby starts without Docker, workers, tests, or credential mutation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-standby-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), JSON.stringify({
    schema: 1, namespace: 'copy-e2e', mode: 'standby', controller: 'host', account_runtime: 'docker',
    account_image: 'codex-account:fake',
  }))
  const bin = path.join(root, 'fake-bin')
  fs.mkdirSync(bin)
  const trace = path.join(root, 'docker-called')
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nprintf called >> '${trace}'\nexit 1\n`, { mode: 0o700 })
  const home = path.join(root, 'vms/vm-copy/codex-native-home')
  fs.mkdirSync(home, { recursive: true })
  const auth = '{"tokens":{"id_token":"fake-id","access_token":"fake-access","refresh_token":"never-refresh-this"}}'
  fs.writeFileSync(path.join(home, 'auth.json'), auth, { mode: 0o600 })
  fs.writeFileSync(path.join(root, 'vms/vm-copy.json'), JSON.stringify({
    id: 'vm-copy', family: 'codex', platform: 'openai', codex_backend: 'official_native',
    native_handoff_required: true, status: 'stopped', schedulable: false, runtime: { type: 'docker' },
  }))
  fs.writeFileSync(path.join(root, 'vms/active.json'), '{"active_vm":null}')
  const gateway = await startGateway({ project: root, env: {
    // No mock guard: the deployment itself must prevent all worker/container startup.
    KIN_CRS_MOCK: '0', KIN_VM_PREFIX: 'copy-e2e', PATH: bin + path.delimiter + process.env.PATH,
  } })
  t.after(() => gateway.stop())
  const health = await fetch(gateway.baseUrl + '/health').then((res) => res.json())
  assert.equal(health.capabilities.controller, 'host')
  assert.equal(health.capabilities.docker_layers, 1)
  assert.equal(health.capabilities.images, false)
  assert.equal(health.capabilities.image_input, true)
  assert.equal(health.capabilities.direct_search, false)
  assert.equal(health.capabilities.native_request_passthrough, false)
  assert.equal((await api(gateway, 'GET', '/admin/vms')).status, 200)
  const blocked = await api(gateway, 'POST', '/v1/responses', { model: 'fake', input: 'do not call upstream' })
  assert.equal(blocked.status, 503)
  assert.equal(blocked.json.error.code, 'deployment_standby')
  const refresh = await api(gateway, 'POST', '/api/panel/vms/vm-copy/codex/refresh', {})
  assert.equal(refresh.status, 503)
  const upgradeStatus = await new Promise((resolve, reject) => {
    const socket = new WebSocket(gateway.baseUrl.replace('http:', 'ws:') + '/v1/responses')
    socket.once('unexpected-response', (_request, response) => {
      response.resume()
      socket.terminate()
      resolve(response.statusCode)
    })
    socket.on('error', (error) => { if (!error.message.includes('closed before')) reject(error) })
    socket.once('open', () => { socket.close(); reject(new Error('Standby accepted an upgrade')) })
  })
  assert.equal(upgradeStatus, 503)
  assert.equal(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'), auth)
  assert.equal(fs.existsSync(trace), false, 'standby must not invoke the Docker CLI')
  assert.equal(fs.existsSync(path.join(root, 'vms/vm-copy/run/codex-kernel.sock')), false)
})
