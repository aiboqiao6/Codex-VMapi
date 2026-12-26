import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { importHostSnapshot } from '../../scripts/lib/host-config-import.mjs'

const snapshot = () => ({
  version: '1.4.01',
  source: { container_id: 'protected', started_at: 'before' },
  env: { VM2API_API_KEY: 'secret-master', VM2API_DB_SECRET: 'secret-db' },
  routing: { codex: { quota: { limit_5h: 0.95 } } },
  schema: [
    { type: 'table', sql: 'CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT)' },
    { type: 'table', sql: 'CREATE TABLE proxies (id TEXT PRIMARY KEY,host TEXT,port INTEGER,username TEXT,password TEXT,native_config TEXT)' },
    { type: 'table', sql: 'CREATE TABLE accounts (id TEXT PRIMARY KEY,vm_id TEXT,platform TEXT,schedulable INTEGER,concurrency INTEGER)' },
    { type: 'table', sql: 'CREATE TABLE account_groups (account_id TEXT, group_id INTEGER)' },
    { type: 'table', sql: 'CREATE TABLE vms (id TEXT PRIMARY KEY,vm_json TEXT)' },
    { type: 'table', sql: 'CREATE TABLE usage_logs (id TEXT)' },
  ],
  tables: {
    settings: [{ key: 'active_vm', value: '"vm-01"' }, { key: 'vm_test_schedule:vm-01', value: '{"enabled":true}' }],
    proxies: [{ id: 'px-a', host: '127.0.0.1', port: 20000, username: 'old', password: 'old', native_config: JSON.stringify({ batch: 'old-batch', node: { type: 'socks5', server: 'example.test', port: 1080 }, route_mode: 'local_proxy' }) }],
    accounts: [{ id: 'gpt', vm_id: 'vm-01', platform: 'openai', schedulable: 1, concurrency: 4 }, { id: 'claude', vm_id: null, platform: 'anthropic', schedulable: 1, concurrency: 2 }],
    account_groups: [{ account_id: 'gpt', group_id: 1 }, { account_id: 'claude', group_id: 2 }],
    vms: [{ id: 'vm-01', vm_json: '{"runtime":{"pid":999}}' }],
  },
  accounts: [{
    vm: { id: 'vm-01', family: 'codex', platform: 'openai', status: 'running', schedulable: true, policy: { weight: 10, maxConcurrency: 1 }, proxy: { id: 'px-a', host: '127.0.0.1', port: 20000 }, runtime: { pid: 999, worker_socket: '/old/run.sock' }, codex: { email: 'a@example.test' } },
    credentials: { accounts: [{ access_token: 'access', refresh_token: 'refresh', id_token: 'id', chatgpt_account_id: 'account' }] },
  }],
})

test('imports original console schema and permissions while removing live runtime ownership', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-import-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const report = await importHostSnapshot(root, snapshot(), { ports: [29001], namespace: 'copy-a' })
  assert.equal(report.accounts, 1)
  const vm = JSON.parse(fs.readFileSync(path.join(root, 'vms/vm-01.json')))
  assert.equal(vm.status, 'stopped')
  assert.equal(vm.schedulable, false)
  assert.equal(vm.native_handoff_required, true)
  assert.equal(vm.codex_backend, 'official_native')
  assert.equal(vm.runtime.pid, null)
  assert.equal(vm.runtime.worker_socket, undefined)
  assert.equal(vm.proxy.port, 29001)
  assert.equal(vm.policy.weight, 10)
  const authPath = path.join(root, 'vms/vm-01/codex-native-home/auth.json')
  assert.equal(JSON.parse(fs.readFileSync(authPath)).tokens.refresh_token, 'refresh')
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600)
  const db = new DatabaseSync(path.join(root, 'data/kin.db'))
  t.after(() => db.close())
  assert.equal(db.prepare('select count(*) n from usage_logs').get().n, 0)
  assert.deepEqual({ ...db.prepare('select * from accounts').get() }, { id: 'gpt', vm_id: 'vm-01', platform: 'openai', schedulable: 0, concurrency: 0 })
  assert.equal(db.prepare('select count(*) n from account_groups').get().n, 1)
  assert.equal(db.prepare('select count(*) n from vms').get().n, 0)
  const proxy = db.prepare('select * from proxies').get()
  assert.notEqual(proxy.password, 'old')
  assert.notEqual(JSON.parse(proxy.native_config).batch, 'old-batch')
  assert.match(JSON.parse(proxy.native_config).batch, /^[a-f0-9]{32}$/, 'the existing proxy core requires a 16-byte hex batch id')
  assert.equal(JSON.parse(proxy.native_config).route_mode, 'local_proxy')
  await assert.rejects(importHostSnapshot(root, snapshot(), { ports: [29002], namespace: 'copy-b' }), /already imported/)
})

test('rejects invalid account ids and incomplete auth before writing runtime files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-bad-import-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bad = snapshot()
  bad.accounts[0].vm.id = '../escape'
  await assert.rejects(importHostSnapshot(root, bad, { ports: [29001], namespace: 'copy' }), /account id/)
  assert.equal(fs.existsSync(path.join(root, 'vms')), false)
  bad.accounts[0].vm.id = 'vm-01'
  bad.accounts[0].credentials.accounts[0].id_token = ''
  await assert.rejects(importHostSnapshot(root, bad, { ports: [29001], namespace: 'copy' }), /complete official/)
})
