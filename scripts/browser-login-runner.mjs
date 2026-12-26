import fs from 'node:fs'
import { spawn } from 'node:child_process'
const id = process.argv[2], binary = process.argv[3]
if (!/^[a-f0-9-]{36}$/.test(id || '') || !(binary?.startsWith('/home/kincli/.kin/official-codex/') || binary === '/opt/official-codex/bin/codex')) process.exit(2)
const config = JSON.parse(fs.readFileSync('/run/kin/browser-environment.json', 'utf8'))
const home = '/home/kincli/.kin/browser-logins/' + id
const env = { ...process.env, CODEX_HOME: home }
for (const key of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key]
Object.assign(env, { HTTP_PROXY: 'http://127.0.0.1:18991', HTTPS_PROXY: 'http://127.0.0.1:18991', ALL_PROXY: 'http://127.0.0.1:18991', NO_PROXY: '' })
const child = spawn(binary, ['app-server', '--listen', 'stdio://', '-c', 'cli_auth_credentials_store="file"',
  '-c', 'features.respect_system_proxy=false', '-c', 'features.system_proxy_fallback=false'],
{ env, cwd: '/home/kincli', stdio: ['pipe', 'pipe', 'ignore'], detached: true })
let ending = false
function stop() {
  if (ending) return
  ending = true
  try { process.kill(-child.pid, 'SIGTERM') } catch {}
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {}; process.exit(0) }, 1500)
  timer.unref()
}
process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout)
process.stdin.on('end', stop); process.on('SIGTERM', stop); process.on('SIGINT', stop)
child.stdin.on('error', stop); child.on('error', () => process.exit(1)); child.on('exit', code => process.exit(code || 0))
