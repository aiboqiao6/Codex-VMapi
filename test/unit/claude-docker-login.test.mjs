import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ClaudeDockerLoginManager } from '../../src/lib/oauth/claude-docker-login.mjs'
import { proxyBindingHash } from '../../src/lib/browser/proxy-environment.mjs'
import { getVm, patchVmRecord } from '../../src/lib/vm/vm-registry.mjs'

function fixture(ops = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-login-'))
  const proxy = {id: 'px-test', host: '127.0.0.1', port: 1080, scheme: 'socks5h'}
  const env = {schema: 1, proxy_id: proxy.id, binding_hash: proxyBindingHash(proxy), timezone: 'UTC', locale: 'en_US.UTF-8', region: 'US'}
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(path.join(root, 'vms/vm-91.json'), JSON.stringify({id: 'vm-91', platform: 'anthropic', family: 'claude', claude_backend: 'original_cli', status: 'stopped', native_handoff_required: false,
    browser_environment: {schema: 1, claude_runtime: 'original-cli-v1'}, proxy, proxy_environment: env, timezone: env.timezone, locale: env.locale, region: env.region}))
  const manager = new ClaudeDockerLoginManager(root, {prepare: async () => {}, inspect: async () => ({State: {Running: true}}),
    start: async () => ({session_id: 'official-test', auth_url: 'https://claude.com/cai/oauth/authorize?state=test'}),
    stop: async () => {}, browser: async () => {}, read: () => ({session_id: 'official-test', status: 'pending', alive: true}), ...ops})
  return {root, manager, dispose: async () => { await manager.close(); fs.rmSync(root, {recursive: true, force: true}) }}
}
const credential = {claudeAiOauth: {accessToken: 'test-access', refreshToken: 'test-refresh', expiresAt: Date.now() + 3600000, scopes: ['user:profile', 'user:inference']}}

test('login-required Claude account can generate a replacement link and enters testing after completion', async () => {
  let ready = false
  const f = fixture({ read: () => ({ session_id: 'official-test', status: ready ? 'login_ready' : 'pending', alive: true }) })
  try {
    patchVmRecord(f.root, 'vm-91', {
      has_token: true,
      claude: { has_access: true, account_uuid: 'acct-old' },
      account_health: { status: 'login_required', reason: 'OAuth 失效' },
    })
    const session = await f.manager.start('vm-91', 'browser', 'user:1')
    assert.equal(session.status, 'pending')
    assert.match(session.auth_url, /^https:\/\/claude\.com\/cai\/oauth\/authorize/)
    const dir = path.join(f.root, 'vms/vm-91/run/auth-login')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'credential.json'), JSON.stringify(credential))
    ready = true
    assert.equal((await f.manager.status('vm-91', session.id, 'user:1')).status, 'completed')
    assert.equal(getVm(f.root, 'vm-91').account_health.status, 'testing')
  } finally { await f.dispose() }
})

test('Claude login stays tenant scoped and shares account login lock', async () => {
  const f = fixture()
  try {
    const s = await f.manager.start('vm-91', 'browser', 'user:1')
    assert.equal(s.status, 'pending')
    await assert.rejects(f.manager.status('vm-91', s.id, 'user:2'), {code: 'login_not_found'})
    await assert.rejects(f.manager.start('vm-91', 'browser', 'user:1'), {code: 'login_in_progress'})
    assert.equal(f.manager.current('vm-91', 'user:2'), null)
    assert.equal((await f.manager.cancel('vm-91', s.id, 'user:1')).status, 'cancelled')
    assert.equal(fs.existsSync(path.join(f.root, 'vms/vm-91/run/claude-enabled')), false)
  } finally { await f.dispose() }
})
test('Claude import uses one credential store and leaves inference stopped', async () => {
  const f = fixture()
  try {
    await f.manager.importCredential('vm-91', credential)
    const vm = getVm(f.root, 'vm-91')
    assert.equal(vm.status, 'stopped')
    assert.equal(vm.claude.has_access, true)
    const home = path.join(f.root, 'vms/vm-91/cli-home/.claude')
    assert.equal(fs.realpathSync(path.join(home, '.credentials.json')), fs.realpathSync(path.join(home, 'credentials.json')))
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'credentials.json'))).claudeAiOauth.accessToken, 'test-access')
    assert.equal(JSON.stringify(vm).includes('test-access'), false)
    await assert.rejects(f.manager.start('vm-91', 'browser', 'user:1'), {code: 'credential_exists'})
  } finally { await f.dispose() }
})
test('proxy changes invalidate a pending login before token commit', async () => {
  const f = fixture()
  try {
    const s = await f.manager.start('vm-91', 'browser', 'user:1')
    patchVmRecord(f.root, 'vm-91', {proxy: {id: 'px-changed'}})
    await assert.rejects(f.manager.callback('vm-91', s.id, 'user:1', 'code#state'), {code: 'proxy_environment_unknown'})
    assert.equal(getVm(f.root, 'vm-91').has_token, undefined)
  } finally { await f.dispose() }
})
test('automatic browser completion commits credentials without starting inference', async () => {
  let ready = false
  const f = fixture({read: () => ({session_id: 'official-test', status: ready ? 'login_ready' : 'pending', alive: true})})
  try {
    const s = await f.manager.start('vm-91', 'browser', 'user:1')
    const dir = path.join(f.root, 'vms/vm-91/run/auth-login'); fs.mkdirSync(dir, {recursive: true})
    fs.writeFileSync(path.join(dir, 'credential.json'), JSON.stringify(credential)); ready = true
    assert.equal((await f.manager.status('vm-91', s.id, 'user:1')).status, 'completed')
    assert.equal(getVm(f.root, 'vm-91').status, 'stopped')
  } finally { await f.dispose() }
})
