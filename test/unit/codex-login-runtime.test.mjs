import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildLoginContainerArgs } from '../../src/lib/transport/codex-login-runtime.mjs'
import { claimCodexLogin, releaseCodexLogin } from '../../src/lib/transport/codex-login-lock.mjs'
import { startCodexAccountContainer } from '../../src/lib/vm/codex-account-container.mjs'

test('authorization uses the account image with an isolated home and a verified read-only official package', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'login-runtime-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const vm = {
    id: 'vm-01',
    kernel: 'ubuntu-24.04',
    timezone: 'America/Los_Angeles',
    locale: 'en_US.UTF-8',
    machine: { memory: '512m' },
  }
  const profile = { namespace: 'vm2api-dev', account_image: 'account:test' }
  const stage = path.join(root, '.runtime/codex-logins/test')
  const { name, args } = buildLoginContainerArgs({
    root,
    vm,
    profile,
    stage,
    id: '11111111-1111-4111-8111-111111111111',
    officialPackage: '/verified/package',
    command: ['app-server', '--listen', 'stdio://'],
    env: { HTTPS_PROXY: 'http://proxy.invalid:8080', NO_PROXY: '', OPENAI_API_KEY: 'must-not-pass' },
  })
  assert.match(name, /^vm2api-dev-01-login-/)
  assert.deepEqual(args.slice(0, 3), ['run', '--rm', '-i'])
  assert.deepEqual(args.slice(-5), [
    'account:test',
    '/opt/official-login-codex/bin/codex',
    'app-server',
    '--listen',
    'stdio://',
  ])
  assert.equal(args[args.indexOf('--restart') + 1], 'no')
  const mounts = args.filter((_, i) => args[i - 1] === '--mount')
  assert.ok(mounts.some((v) => v.includes(`${stage}/home,dst=/home/kincli`)))
  assert.ok(mounts.some((v) => v.includes('/verified/package,dst=/opt/official-login-codex,readonly')))
  assert.ok(
    mounts.every((v) => !v.includes('/codex-native-home') && !v.includes('/cli-home') && !v.includes('dst=/run/kin')),
  )
  assert.ok(!args.includes('-d') && !args.some((v) => /must-not-pass|docker\.sock/.test(v)))
  assert.ok(args.includes('vm2api.native.role=codex-login-v1'))
})

test('a pending login blocks inference container startup before Docker can run', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'login-lock-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  claimCodexLogin(root, 'vm-01')
  t.after(() => releaseCodexLogin(root, 'vm-01'))
  assert.equal(
    (
      await startCodexAccountContainer({ id: 'vm-01' }, root, {
        run: () => assert.fail('must not start while login owns credentials'),
      })
    ).code,
    'login_in_progress',
  )
})
