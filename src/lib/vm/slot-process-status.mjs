/** Read-only status for the slot detail page. Never return worker identities or credentials. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { slotContainerName } from '../transport/rust-kernel-supervisor.mjs'
import { slotHost } from './slot-host.mjs'
import { runtimeKind } from './runtime-kind.mjs'
import { slotExecArgv } from './slot-exec.mjs'

const exec = promisify(execFile)
const PROBE = String.raw`
set -eu
main=$(tr '\000' '\n' < /proc/1/cmdline | sed -n '1p')
rust=0; go=0; telemetry=0
case "$main" in
  kin-kernel|*/kin-kernel|kin-kernel.bin|*/kin-kernel.bin) rust=1 ;;
  */ld-linux-*.so.*|*/qemu-*)
    # The shipped kernel uses a bundled glibc loader as PID1's executable; on
    # an ARM64 host binfmt QEMU is PID1's executable and the program is argv[1].
    if tr '\000' '\n' < /proc/1/cmdline | grep -Eq '(^|/)kin-kernel(\.bin)?$'; then rust=1; fi
    ;;
esac
printf 'rust_pid1=%s\ngo_worker_pid1=%s\ngo_telemetry=%s\n' "$rust" "$go" "$telemetry"
`

function isSafeSlotId(id) {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(String(id || ''))
}

export async function readSlotProcessStatus({ projectRoot, vm, run = exec, timeoutMs = 2500 } = {}) {
  const unknown = { telemetry: { enabled: null, running: null }, process_topology: null }
  if (!projectRoot || !isSafeSlotId(vm?.id)) return unknown
  const enabled = false
  const kind = runtimeKind(vm)
  if (kind !== 'docker') return { ...unknown, telemetry: { enabled, running: null } }
  const host = slotHost(vm)
  if (host.native) return { ...unknown, telemetry: { enabled, running: false } }
  try {
    const env = host.dockerEnv()
    const target = { ...vm, runtime: { ...(vm.runtime || {}), container: slotContainerName({ vm }), type: kind } }
    const { stdout } = await run('docker', slotExecArgv(target, ['sh', '-c', PROBE]), {
      timeout: timeoutMs,
      maxBuffer: 4096,
      encoding: 'utf8',
      ...(env ? { env } : {}),
    })
    const match = String(stdout)
      .trim()
      .match(/^rust_pid1=([01])\ngo_worker_pid1=([01])\ngo_telemetry=([01])$/)
    if (!match) return { ...unknown, telemetry: { enabled, running: null } }
    const topology = { rust_pid1: match[1] === '1', go_worker_pid1: match[2] === '1', go_telemetry: match[3] === '1' }
    return { telemetry: { enabled, running: topology.go_telemetry }, process_topology: topology }
  } catch {
    // A stopped container, denied Docker access, or timeout must not break the detail page.
    return { ...unknown, telemetry: { enabled, running: null } }
  }
}
