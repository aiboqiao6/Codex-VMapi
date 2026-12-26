import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const actions = ['start', 'stop', 'status', 'logs', 'password']
const action = process.argv[2]
if (!actions.includes(action) || process.argv.length !== 3) process.exit(2)
const windows = process.platform === 'win32'
if (!windows && process.platform !== 'darwin') {
  console.error('仅支持 macOS 和 Windows 11')
  process.exit(1)
}
const [command, ...args] = windows
  ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', './windows.ps1', action]
  : ['bash', './start.sh', action]
const result = spawnSync(command, args, {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  stdio: 'inherit',
})
if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
