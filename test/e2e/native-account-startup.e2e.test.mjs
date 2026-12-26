import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startGateway } from '../harness.mjs'

test('gateway listens when a stopped native account cannot verify its proxy exit', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-exit-e2e-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.writeFileSync(
    path.join(root, '.runtime/host-deployment.json'),
    JSON.stringify({
      schema: 1,
      namespace: 'startup-test',
      mode: 'active',
      controller: 'host',
      account_runtime: 'docker',
      account_image: 'account:fake',
    }),
  )
  const vm = {
    id: 'vm-01',
    family: 'codex',
    platform: 'openai',
    status: 'running',
    codex_backend: 'official_native',
    native_handoff_required: false,
    timezone: 'UTC',
    locale: 'en_US.UTF-8',
    proxy: { id: 'px-startup', scheme: 'socks5', host: '127.0.0.1', port: 9 },
    runtime: { type: 'docker' },
  }
  const home = path.join(root, 'vms/vm-01/codex-native-home')
  fs.mkdirSync(home, { recursive: true })
  const credentials = JSON.stringify({ tokens: { access_token: 'dummy-only' } })
  fs.writeFileSync(path.join(home, 'auth.json'), credentials)
  const record = path.join(root, 'vms/vm-01.json')
  fs.writeFileSync(record, JSON.stringify(vm))
  fs.writeFileSync(path.join(root, 'vms/active.json'), '{"active_vm":null}')
  const bin = path.join(root, 'fake-bin')
  fs.mkdirSync(bin)
  const trace = path.join(root, 'docker-trace')
  const inspect = JSON.stringify([
    {
      Id: 'fake-owned',
      State: { Running: false },
      Config: {
        Labels: {
          'vm2api.deployment': 'startup-test',
          'vm2api.account': 'vm-01',
          'vm2api.native.role': 'codex-account-v1',
        },
      },
    },
  ])
  fs.writeFileSync(
    path.join(bin, 'docker'),
    [
      '#!/bin/sh',
      "printf '%s\\n' \"$1\" >> '" + trace + "'",
      'if [ "$1" = inspect ]; then',
      "cat <<'INSPECT'",
      inspect,
      'INSPECT',
      'elif [ "$1" = ps ]; then',
      'exit 0',
      'else',
      'exit 1',
      'fi',
      '',
    ].join('\n'),
    { mode: 0o700 },
  )
  const gateway = await startGateway({ project: root, env: { PATH: bin + path.delimiter + process.env.PATH } })
  t.after(() => gateway.stop())
  assert.equal((await fetch(gateway.baseUrl + '/health')).status, 200)
  assert.match(gateway.stderr(), /restore deferred; gateway startup continues/)
  assert.match(gateway.stderr(), /native_exit_geo_unverified/)
  assert.equal(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'), credentials)
  const commands = fs.readFileSync(trace, 'utf8').trim().split('\n')
  assert.ok(
    commands.every((command) => !['run', 'start', 'stop', 'restart', 'update', 'rm'].includes(command)),
    commands.join(','),
  )
})
