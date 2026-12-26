import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LIVE_CONFIG_EXPORT, importHostSnapshot } from './lib/host-config-import.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const guest = (...args) => execFileSync('limactl', ['shell', 'vm2api', 'sudo', 'docker', ...args], {
  maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
})
const inspect = () => {
  const row = JSON.parse(guest('inspect', 'vm2api'))[0]
  return { container_id: row.Id, pid: row.State.Pid, started_at: row.State.StartedAt }
}
const before = inspect()
const snapshot = JSON.parse(guest('exec', 'vm2api', 'node', '--input-type=module', '-e', LIVE_CONFIG_EXPORT))
snapshot.source = before
const report = await importHostSnapshot(root, snapshot)
const after = inspect()
if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Source service changed during export')
console.log(JSON.stringify(report, null, 2))
