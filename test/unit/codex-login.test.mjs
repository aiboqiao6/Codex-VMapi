import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CodexLoginManager } from '../../src/lib/oauth/codex-login.mjs'

const auth = {
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    access_token: 'new-access',
    refresh_token: 'new-refresh',
    id_token: 'new-id',
    account_id: 'account-new',
  },
  last_refresh: '2026-11-05T00:00:00Z',
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'vms/vm-01/codex-native-home')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'auth.json'), '{"old":true}')
  fs.writeFileSync(path.join(home, 'installation_id'), 'original-installation')
  const vm = {
    id: 'vm-01',
    status: 'stopped',
    codex_backend: 'official_native',
    native_handoff_required: false,
    schedulable: false,
    schedule_manual: true,
    account_health: { status: 'degraded' },
    proxy: { id: 'p1' },
    owner_user_id: 'tenant-a',
  }
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(vm))
  const runtimes = []
  const createRuntime = async () => {
    const rpc = new EventEmitter()
    rpc.start = async () => {}
    rpc.calls = []
    rpc.call = async (method, params) => {
      rpc.calls.push({ method, params })
      return params.type === 'chatgptDeviceCode'
        ? {
            type: 'chatgptDeviceCode',
            loginId: 'official-login',
            verificationUrl: 'https://auth.openai.com/codex/device',
            userCode: 'ABCD-EFGH',
          }
        : {
            type: 'chatgpt',
            loginId: 'official-login',
            authUrl:
              'https://auth.openai.com/oauth/authorize?state=state-1&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback',
          }
    }
    const dir = fs.mkdtempSync(path.join(root, 'login-stage-'))
    const runtime = {
      rpc,
      authFile: path.join(dir, 'auth.json'),
      stopped: false,
      callback: async (url) => {
        runtime.callbackUrl = url
      },
      stop: async () => {
        runtime.stopped = true
      },
    }
    runtimes.push(runtime)
    return runtime
  }
  const manager = new CodexLoginManager({ root, createRuntime, ttlMs: 3000 })
  t.after(() => manager.close())
  const complete = async (runtime = runtimes[0]) => {
    fs.writeFileSync(runtime.authFile, JSON.stringify(auth))
    runtime.rpc.emit('notification', {
      method: 'account/login/completed',
      params: { loginId: 'official-login', success: true },
    })
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { root, home, vm, manager, runtimes, complete }
}

test('browser OAuth promotes only official completion and preserves installation/manual state', async (t) => {
  const f = fixture(t),
    session = await f.manager.start('vm-01', 'browser', 'tenant-a')
  assert.equal(session.status, 'pending')
  assert.equal(session.method, 'browser')
  assert.match(session.auth_url, /^https:\/\/auth.openai.com\//)
  assert.equal(fs.readFileSync(path.join(f.home, 'auth.json'), 'utf8'), '{"old":true}')
  await f.complete()
  const done = await f.manager.status('vm-01', session.id, 'tenant-a')
  assert.equal(done.status, 'completed')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home, 'auth.json'))), auth)
  assert.equal(fs.readFileSync(path.join(f.home, 'installation_id'), 'utf8'), 'original-installation')
  const vm = JSON.parse(fs.readFileSync(path.join(f.root, 'vms/vm-01.json')))
  assert.equal(vm.schedulable, false)
  assert.equal(vm.schedule_manual, true)
  assert.equal(vm.account_health.status, 'degraded')
  assert.equal(f.runtimes[0].stopped, true)
  assert.doesNotMatch(JSON.stringify(done), /new-access|new-refresh|new-id|state-1/)
})

test('device authorization uses the official device RPC and exposes only the verification code', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'device', 'tenant-a')
  assert.equal(s.user_code, 'ABCD-EFGH')
  assert.equal(s.verification_url, 'https://auth.openai.com/codex/device')
  assert.equal(f.runtimes[0].rpc.calls[0].params.type, 'chatgptDeviceCode')
  await f.complete()
  assert.equal((await f.manager.status('vm-01', s.id, 'tenant-a')).status, 'completed')
})

test('browser callback accepts only the exact loopback redirect and matching OAuth state', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'browser', 'tenant-a')
  for (const url of [
    'https://evil.test/auth/callback?code=x&state=state-1',
    'http://127.0.0.1:1455/other?code=x&state=state-1',
    'http://127.0.0.1:1455/auth/callback?code=x&state=wrong',
  ])
    await assert.rejects(f.manager.callback('vm-01', s.id, 'tenant-a', url), { code: 'invalid_login_callback' })
  assert.equal(f.runtimes[0].callbackUrl, undefined)
  await f.manager.callback('vm-01', s.id, 'tenant-a', 'http://127.0.0.1:1455/auth/callback?code=once&state=state-1')
  assert.match(f.runtimes[0].callbackUrl, /code=once/)
})

test('sessions reject other tenants, duplicate starts, and maintenance-held accounts', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'device', 'tenant-a')
  await assert.rejects(f.manager.status('vm-01', s.id, 'tenant-b'), { status: 404 })
  await assert.rejects(f.manager.cancel('vm-01', s.id, 'tenant-b'), { status: 404 })
  await assert.rejects(f.manager.start('vm-01', 'browser', 'tenant-a'), { code: 'login_in_progress' })
  await f.manager.cancel('vm-01', s.id, 'tenant-a')
  assert.equal(f.runtimes[0].stopped, true)
  fs.mkdirSync(path.join(f.root, '.runtime'))
  fs.writeFileSync(path.join(f.root, '.runtime/account-network-hold.json'), '{"active":true}')
  await assert.rejects(f.manager.start('vm-01', 'device', 'tenant-a'), { code: 'account_network_hold' })
  assert.equal(f.runtimes.length, 1)
})

test('changed credentials or proxy during authorization cannot overwrite newer account data', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'browser', 'tenant-a')
  fs.writeFileSync(path.join(f.home, 'auth.json'), '{"newer":true}')
  await f.complete()
  assert.equal((await f.manager.status('vm-01', s.id, 'tenant-a')).status, 'failed')
  assert.equal(fs.readFileSync(path.join(f.home, 'auth.json'), 'utf8'), '{"newer":true}')
})

test('late success after cancellation never changes credentials', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'device', 'tenant-a')
  await f.manager.cancel('vm-01', s.id, 'tenant-a')
  await f.complete()
  assert.equal((await f.manager.status('vm-01', s.id, 'tenant-a')).status, 'cancelled')
  assert.equal(fs.readFileSync(path.join(f.home, 'auth.json'), 'utf8'), '{"old":true}')
})

test('successful official completion wins over a callback transport closing during cleanup', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'browser', 'tenant-a')
  f.runtimes[0].callback = async () => {
    await f.complete()
    throw new Error('container exited after success')
  }
  const result = await f.manager.callback(
    'vm-01',
    s.id,
    'tenant-a',
    'http://127.0.0.1:1455/auth/callback?code=once&state=state-1',
  )
  assert.equal(result.status, 'completed')
})

test('failed official login and expired attempts preserve previous credentials', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'device', 'tenant-a')
  f.runtimes[0].rpc.emit('notification', {
    method: 'account/login/completed',
    params: { loginId: 'official-login', success: false, error: 'private server details' },
  })
  await new Promise((resolve) => setImmediate(resolve))
  const failed = await f.manager.status('vm-01', s.id, 'tenant-a')
  assert.equal(failed.status, 'failed')
  assert.doesNotMatch(JSON.stringify(failed), /private server details/)
  f.manager.ttlMs = 20
  const short = await f.manager.start('vm-01', 'browser', 'tenant-a')
  await new Promise((resolve) => setTimeout(resolve, 35))
  assert.equal((await f.manager.status('vm-01', short.id, 'tenant-a')).status, 'expired')
  assert.equal(f.runtimes[1].stopped, true)
  assert.equal(fs.readFileSync(path.join(f.home, 'auth.json'), 'utf8'), '{"old":true}')
})

test('maintenance enabled before official completion prevents credential promotion', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'device', 'tenant-a')
  fs.mkdirSync(path.join(f.root, '.runtime'))
  fs.writeFileSync(path.join(f.root, '.runtime/account-network-hold.json'), '{"active":true}')
  await f.complete()
  assert.equal((await f.manager.status('vm-01', s.id, 'tenant-a')).status, 'failed')
  assert.equal(fs.readFileSync(path.join(f.home, 'auth.json'), 'utf8'), '{"old":true}')
})

test('account ownership changing during login prevents a previous tenant from replacing credentials', async (t) => {
  const f = fixture(t),
    s = await f.manager.start('vm-01', 'device', 'tenant-a')
  fs.writeFileSync(path.join(f.root, 'vms/vm-01.json'), JSON.stringify({ ...f.vm, owner_user_id: 'tenant-b' }))
  await f.complete()
  assert.equal((await f.manager.status('vm-01', s.id, 'tenant-a')).status, 'failed')
  assert.equal(fs.readFileSync(path.join(f.home, 'auth.json'), 'utf8'), '{"old":true}')
})
