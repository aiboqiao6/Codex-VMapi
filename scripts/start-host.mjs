import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readHostDeployment, assertHostController } from '../src/lib/core/host-deployment.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const profile = readHostDeployment(root)
if (!profile) throw new Error('Run start.command on macOS or start.cmd on Windows to initialize Codex-VMapi')
assertHostController(profile)
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 16)) throw new Error('Node.js >=22.16 is required')
const secrets = JSON.parse(fs.readFileSync(path.join(root, '.runtime/host-secrets.json'), 'utf8'))
for (const key of Object.keys(process.env))
  if (/^(KIN_|VM2API_|PUBLIC_|DOCKER_)/.test(key) || /^(https?|all|no)_proxy$/i.test(key)) delete process.env[key]
Object.assign(process.env, secrets, {
  KIN_PROJECT_ROOT: root, VM2API_HOST_ROOT: root, KIN_DATA_DIR: path.join(root, 'data'),
  KIN_CAPTURES_DIR: path.join(root, 'data/captures'), KIN_VM_PREFIX: profile.namespace,
  HOST: '127.0.0.1', PORT: String(profile.port || 8791), NODE_ENV: 'production',
  KIN_PROXY_CORE_BIND: profile.mode === 'active' ? '0.0.0.0' : '127.0.0.1',
  KIN_PROXY_CORE_BIN: path.join(root, 'bin/mihomo'),
  KIN_LOCAL_PROXY_URL: profile.local_proxy_url || (process.platform === 'linux' ? 'http://192.168.5.2:51689' : 'http://127.0.0.1:51689'),
})
process.chdir(root)
const pidFile = path.join(root, '.runtime/host-control.pid')
if (fs.existsSync(pidFile)) {
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  if (Number.isSafeInteger(pid) && pid > 1) {
    try { process.kill(pid, 0); throw new Error('This fork already has a running controller') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}
fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })
process.on('exit', () => {
  try { if (fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pidFile) } catch {}
})
console.log(`\nCodex-VMapi\n${'─'.repeat(46)}\n控制台    http://127.0.0.1:${process.env.PORT}/console\n运行方式  宿主机 Node.js → Docker 账号 → Codex\n账号状态  ${profile.mode === 'standby' ? '迁移待机（不刷新凭证、不运行测试）' : '按账号调度策略运行'}\n项目目录  ${root}\n${'─'.repeat(46)}\n`)
await import(pathToFileURL(path.join(root, 'src/server.mjs')).href)
