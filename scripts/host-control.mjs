import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readHostDeployment } from '../src/lib/core/host-deployment.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const profile = readHostDeployment(root)
if (!profile) throw new Error('Host deployment configuration missing')
const action = process.argv[2] || 'status'
let pid = 0
try { pid = Number(fs.readFileSync(path.join(root, '.runtime/host-control.pid'), 'utf8').trim()) }
catch (error) { if (error.code !== 'ENOENT') throw error }
if (action === 'status') {
  let healthy = false
  try { healthy = (await fetch(`http://127.0.0.1:${profile.port}/healthz`, { signal: AbortSignal.timeout(2000) })).ok } catch {}
  console.log(`Codex-VMapi 控制台：${healthy ? '运行中' : '未运行'}\n端口：${profile.port}\n模式：${profile.mode}\n账号容器命名空间：${profile.namespace}`)
} else if (action === 'stop') {
  if (!Number.isSafeInteger(pid) || pid <= 1) { console.log('副本控制台未运行'); process.exit(0) }
  let cwd, args
  try {
    process.kill(pid, 0)
    if (process.platform === 'linux') {
      cwd = fs.readlinkSync(`/proc/${pid}/cwd`)
      args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
    } else {
      cwd = execFileSync('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' })
        .split('\n').find((line) => line.startsWith('n'))?.slice(1)
      args = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' })
    }
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'ENOENT') { console.log('副本控制台已停止'); process.exit(0) }
    throw error
  }
  if (cwd !== root || !args.includes('scripts/start-host.mjs')) throw new Error('PID ownership mismatch; no process was signalled')
  process.kill(pid, 'SIGTERM')
  console.log('已请求停止本副本控制台；账号容器和原服务不受影响。')
} else throw new Error('usage: node scripts/host-control.mjs status|stop')
