import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { allocateYamlPorts } from '../../src/lib/vm/proxy-yaml-core.mjs'
import { isValidVmId } from '../../src/lib/vm/vm-file.mjs'

const quote = (name) => `"${String(name).replaceAll('"', '""')}"`
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(file, 0o600)
}

/** Read-only source export. One consistent SQLite read transaction; no live DB backup/checkpoint. */
export const LIVE_CONFIG_EXPORT = String.raw`
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('data/kin.db', {readOnly:true});
const keep = new Set(['schema_migrations','settings','users','groups','api_keys','accounts',
 'account_groups','account_allocations','proxies','vm_pools','vm_pool_members',
 'api_endpoints','api_endpoint_keys','api_endpoint_models']);
const tables = {};
db.exec('BEGIN');
try {
 const schema = db.prepare("select type,name,sql from sqlite_master where sql is not null and name not like 'sqlite_%' order by case type when 'table' then 0 else 1 end, rowid").all();
 for(const row of schema.filter(r => r.type === 'table' && keep.has(r.name))) {
   tables[row.name] = db.prepare('select * from "'+row.name.replaceAll('"','""')+'"').all();
 }
 const accounts = fs.readdirSync('vms').filter(n => /^vm-[A-Za-z0-9_-]+\.json$/.test(n)).map(n => {
   const vm = JSON.parse(fs.readFileSync('vms/'+n,'utf8'));
   if(vm.family !== 'codex' && vm.platform !== 'openai') return null;
   const credentials = JSON.parse(fs.readFileSync('vms/'+vm.id+'/codex-credentials.json','utf8'));
   return {vm,credentials};
 }).filter(Boolean);
 const env = {};
 for(const key of ['VM2API_API_KEY','KIN_API_KEY','VM2API_DB_SECRET','KIN_DB_SECRET',
  'VM2API_API_KEY_HASH_SECRET','KIN_API_KEY_HASH_SECRET','VM2API_ADMIN_USER','KIN_ADMIN_USER',
  'VM2API_ADMIN_PASSWORD','KIN_ADMIN_PASSWORD','VM2API_PANEL_SESSION_SECRET','KIN_PANEL_SESSION_SECRET'])
  if(process.env[key]) env[key] = process.env[key];
 const routing = JSON.parse(fs.readFileSync('src/config/routing.json','utf8'));
 console.log(JSON.stringify({version:fs.readFileSync('VERSION','utf8').trim(),schema,tables,accounts,routing,env}));
 db.exec('COMMIT');
} catch(error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
`

/** Import into a fresh fork only. Credentials stay dormant until an explicit source handoff. */
export async function importHostSnapshot(root, snapshot, { ports, namespace = 'codex-vmapi' } = {}) {
  root = path.resolve(root)
  if (!/^[a-z][a-z0-9-]{2,30}$/.test(namespace)) throw new Error('invalid deployment namespace')
  if (fs.existsSync(path.join(root, 'data')) || fs.existsSync(path.join(root, 'vms')))
    throw new Error('Configuration already imported; refusing to overwrite')
  if (!snapshot?.accounts?.length || !snapshot.tables || !snapshot.schema)
    throw new Error('Source snapshot is incomplete')
  const accounts = structuredClone(snapshot.accounts)
  const ids = new Set()
  for (const { vm, credentials } of accounts) {
    if (!isValidVmId(vm?.id) || ids.has(vm.id)) throw new Error('Invalid or duplicate account id')
    ids.add(vm.id)
    const token = credentials?.accounts?.[0]
    if (![token?.access_token, token?.refresh_token, token?.id_token].every((x) => typeof x === 'string' && x.length))
      throw new Error('Account requires complete official credentials: ' + vm.id)
  }
  if (!snapshot.env?.VM2API_API_KEY && !snapshot.env?.KIN_API_KEY) throw new Error('Source API key missing')
  const tables = structuredClone(snapshot.tables)
  const proxies = tables.proxies || []
  const yamlRows = proxies.filter((row) => row.native_config)
  ports ||= await allocateYamlPorts(yamlRows.length)
  if (ports.length !== yamlRows.length || new Set(ports).size !== ports.length ||
      ports.some((port) => !Number.isInteger(port) || port < 1024 || port > 65535))
    throw new Error('Invalid independent proxy ports')
  const batches = new Map()
  for (const [index, row] of yamlRows.entries()) {
    const descriptor = JSON.parse(row.native_config)
    if (!descriptor.node || !descriptor.batch) throw new Error('Incomplete YAML proxy descriptor')
    if (!batches.has(descriptor.batch)) batches.set(descriptor.batch, crypto.randomBytes(16).toString('hex'))
    descriptor.batch = batches.get(descriptor.batch)
    row.native_config = JSON.stringify(descriptor)
    row.host = '127.0.0.1'
    row.port = ports[index]
    row.username = crypto.randomBytes(12).toString('hex')
    row.password = crypto.randomBytes(24).toString('hex')
    if ('raw' in row) row.raw = `socks5://${row.username}:${row.password}@127.0.0.1:${row.port}`
  }
  const at = new Date().toISOString()
  const stage = path.join(root, '.runtime', 'import-' + crypto.randomUUID())
  fs.mkdirSync(stage, { recursive: true, mode: 0o700 })
  for (const { vm, credentials } of accounts) {
    const bound = proxies.find((proxy) => proxy.id === vm.proxy?.id)
    if (bound?.native_config) Object.assign(vm.proxy, {
      host: bound.host, port: bound.port, username: bound.username, password: bound.password,
      url: `socks5://${bound.username}:${bound.password}@${bound.host}:${bound.port}`,
    })
    const previous = { status: vm.status, schedulable: vm.schedulable, schedule_manual: vm.schedule_manual,
      schedule_disabled_reason: vm.schedule_disabled_reason, runtime: vm.runtime }
    Object.assign(vm, {
      status: 'stopped', schedulable: false, schedule_manual: true,
      schedule_disabled_reason: 'host_migration_standby', codex_backend: 'official_native',
      native_handoff_required: true, node_id: null,
      runtime: { type: 'docker', pid: null, stopped: true },
      migration: { imported_at: at, source_version: snapshot.version, previous },
    })
    delete vm.claude
    save(path.join(stage, 'vms', `${vm.id}.json`), vm)
    const token = credentials.accounts[0]
    const home = path.join(stage, 'vms', vm.id, 'codex-native-home')
    save(path.join(home, 'auth.json'), { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: {
      access_token: token.access_token, refresh_token: token.refresh_token, id_token: token.id_token,
      account_id: token.chatgpt_account_id || vm.codex?.chatgpt_account_id || null,
    }, last_refresh: at })
    fs.writeFileSync(path.join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n[features]\nrespect_system_proxy = false\nsystem_proxy_fallback = false\n', { mode: 0o600 })
  }
  save(path.join(stage, 'vms/active.json'), { active_vm: null })
  tables.accounts = (tables.accounts || []).filter((row) => ids.has(row.vm_id) && row.platform === 'openai')
  const accountIds = new Set(tables.accounts.map((row) => row.id))
  for (const row of tables.accounts) Object.assign(row, { schedulable: 0, concurrency: 0 })
  tables.account_groups = (tables.account_groups || []).filter((row) => accountIds.has(row.account_id))
  tables.account_allocations = []
  // Slot records are rebuilt from the sanitized JSON; old sockets/PIDs never enter the new DB.
  tables.vms = []
  tables.settings = (tables.settings || []).filter((row) => !['active_vm', 'onboarding_state', 'price_catalog_modelsdev'].includes(row.key))
  const dbDir = path.join(stage, 'data')
  fs.mkdirSync(dbDir, { mode: 0o700 })
  const db = new DatabaseSync(path.join(dbDir, 'kin.db'))
  try {
    db.exec('BEGIN')
    for (const item of snapshot.schema.filter((item) => item.type === 'table')) db.exec(item.sql)
    for (const [table, rows] of Object.entries(tables)) {
      if (!rows.length) continue
      const columns = Object.keys(rows[0])
      const statement = db.prepare(`INSERT INTO ${quote(table)} (${columns.map(quote).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      for (const row of rows) statement.run(...columns.map((col) => row[col] ?? null))
    }
    for (const item of snapshot.schema.filter((item) => item.type !== 'table')) db.exec(item.sql)
    db.exec('COMMIT')
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Imported database integrity check failed')
    const fk = db.prepare('PRAGMA foreign_key_check').all()
    if (fk.length) throw new Error('Imported database has foreign key violations')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
  } finally { db.close() }
  fs.chmodSync(path.join(dbDir, 'kin.db'), 0o600)
  const profile = { schema: 1, mode: 'standby', namespace, port: 8791, controller: 'host',
    account_runtime: 'docker', account_image: 'vm2api-codex-account:0.160.0-local',
    source_handoff_required: true, imported_at: at }
  const report = { imported_at: at, source_version: snapshot.version, source: snapshot.source,
    accounts: accounts.length, proxies: proxies.length, api_keys: (tables.api_keys || []).length,
    users: (tables.users || []).length, pools: (tables.vm_pools || []).length,
    mode: 'standby', controller: 'host', account_runtime: 'one_container_one_codex_client',
    live_source_modified: false, logs_copied: false }
  save(path.join(root, '.runtime', 'source-config.json'), snapshot)
  save(path.join(root, '.runtime', 'host-secrets.json'), snapshot.env)
  save(path.join(root, '.runtime', 'host-deployment.json'), profile)
  save(path.join(root, '.runtime', 'migration-report.json'), report)
  save(path.join(root, 'src/config/routing.json'), snapshot.routing)
  fs.renameSync(path.join(stage, 'data'), path.join(root, 'data'))
  fs.renameSync(path.join(stage, 'vms'), path.join(root, 'vms'))
  return report
}
