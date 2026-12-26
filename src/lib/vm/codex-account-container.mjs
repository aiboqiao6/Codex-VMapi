import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readHostDeployment } from '../core/host-deployment.mjs'
import { isValidVmId } from './vm-file.mjs'
import { readMountedComputer } from '../identity/slot-computer.mjs'
import { slotMemory, slotDockerCpus } from './machine-spec.mjs'
import { nativeReleaseBridge } from '../transport/codex-native-release.mjs'
import { accountNetworkAllowed } from '../transport/account-network-hold.mjs'
import { verifyNativeAccountGeography } from './native-account-geography.mjs'
import { codexLoginActive } from '../transport/codex-login-lock.mjs'
import { patchVmRecord } from './vm-registry.mjs'
import { browserNetworkName } from '../browser/browser-network.mjs'
import { isMissingContainerMessage } from './docker-container.mjs'

export const NATIVE_ACCOUNT_ROLE = 'codex-account-v1'
const fail = (code) => ({ ok: false, code, error: code })
const exec = promisify(execFile)
const accountOperations = new Map()

export function nativeAccountOperationPending(name) {
  return accountOperations.has(name)
}

/** Keep mutations of a single container in order. Separate containers progress independently. */
export async function runNativeAccountOperation(name, operation) {
  const previous = accountOperations.get(name)
  const job = Promise.resolve(previous).catch(() => {}).then(operation)
  accountOperations.set(name, job)
  try {
    return await job
  } finally {
    if (accountOperations.get(name) === job) accountOperations.delete(name)
  }
}

async function docker(args) {
  try {
    const { stdout } = await exec(args[0], args.slice(1), { timeout: 90_000, killSignal: 'SIGKILL' })
    return { ok: true, stdout: stdout.trim() }
  } catch (error) {
    // Commands have no credential arguments. Never echo container diagnostics or configuration.
    return { ok: false, code: error.code, stderr: String(error.stderr || error.message) }
  }
}
export function nativeAccountName(vm, profile) {
  if (!isValidVmId(vm?.id) || !/^[a-z][a-z0-9-]{2,30}$/.test(profile?.namespace)) throw new Error('invalid native account identity')
  return `${profile.namespace}-${vm.id.replace(/^vm-/, '')}`
}

export function nativeAccountImage(vm, profile) {
  if (vm.browser_environment?.schema === 1) {
    if (!/^sha256:[a-f0-9]{64}$/.test(vm.browser_environment.image || '')) throw new Error('Invalid browser image')
    return vm.browser_environment.image
  }
  if (vm.kernel && vm.kernel !== 'ubuntu-24.04' && !profile.account_images?.[vm.kernel])
    throw new Error('No native Codex image is configured for this account OS')
  const image = profile.account_images?.[vm.kernel || 'ubuntu-24.04'] || profile.account_image
  if (typeof image !== 'string' || !/^[a-zA-Z0-9/_.:@-]+$/.test(image)) throw new Error('invalid account image')
  return image
}

/** Same per-account numeric uid/gid contract as the original slot runtime. */
export function nativeAccountUid(vm) {
  const index = /^vm-(\d+)$/.exec(vm.id)?.[1] || /^0*(\d+)$/.exec(vm.name || '')?.[1] || 1
  const uid = Number(process.env.KIN_VM_UID_BASE || 10000) + Number(index)
  const gid = Number(process.env.KIN_VM_GID || 987)
  if (![uid, gid].every((id) => Number.isInteger(id) && id > 0 && id < 2 ** 31)) throw new Error('Invalid account uid/gid')
  return { uid, gid }
}

export function buildCodexAccountArgs(root, vm, profile, routing = {}) {
  const name = nativeAccountName(vm, profile)
  const base = path.resolve(root, 'vms', vm.id)
  if (base.includes(',')) throw new Error('Docker bind source must not contain commas')
  const memory = profile.account_memory_unlimited === true ? null : slotMemory(vm, routing)
  const cpus = slotDockerCpus(vm)
  const { uid, gid } = nativeAccountUid(vm)
  const zone = timezonePath(vm.timezone || 'UTC')
  if (!/^[a-z]{2}_[A-Z]{2}\.UTF-8$|^C\.UTF-8$/.test(vm.locale || 'en_US.UTF-8')) throw new Error('Invalid account locale')
  const browser = vm.browser_environment?.schema === 1
  const network = browser && vm.browser_environment.network_name || 'bridge'
  if (!['bridge', browserNetworkName(profile.namespace, 4), browserNetworkName(profile.namespace, 6)].includes(network)) throw new Error('Invalid browser network')
  const computer = readMountedComputer(path.resolve(root), vm.id)
  return ['docker', 'run', '-d', '--name', name, '--hostname', computer?.hostname || vm.fingerprint?.hostname || name,
    '--network', network, ...(!browser ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
    '--restart', 'no', '--init', '--read-only',
    '--user', `${uid}:${gid}`,
    ...(memory ? ['--memory', memory, '--memory-swap', memory] : []),
    ...(cpus > 0 ? ['--cpus', String(cpus)] : []),
    '--pids-limit', browser ? '768' : '256', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(browser ? ['--security-opt', 'seccomp=' + path.join(root, 'deploy/browser-seccomp.json'), '--label', 'vm2api.browser=1', '--label', 'vm2api.browser.network=2'] : []),
    '--tmpfs', browser ? '/tmp:rw,noexec,nosuid,size=256m' : '/tmp:rw,noexec,nosuid,size=32m',
    '--label', `vm2api.deployment=${profile.namespace}`, '--label', `vm2api.account=${vm.id}`,
    '--label', `vm2api.native.role=${NATIVE_ACCOUNT_ROLE}`, '--label', `kin.vm.id=${vm.id}`,
    '--label', 'kin.vm=1', '--label', `kin.vm.name=${vm.id.replace(/^vm-/, '')}`,
    '--label', `kin.vm.os=${vm.kernel || 'ubuntu-24.04'}`, '--label', 'kin.vm.runtime=docker',
    '--label', 'kin.vm.role=codex',
    '--mount', `type=bind,src=${base}/run,dst=/run/kin`,
    '--mount', `type=bind,src=${base}/cli-home,dst=/home/kincli`,
    '--mount', `type=bind,src=${base}/codex-native-home,dst=/home/kincli/.codex`,
    '--mount', `type=bind,src=${zone},dst=/etc/localtime,readonly`,
    '--mount', `type=bind,src=${base}/run/timezone,dst=/etc/timezone,readonly`,
    ...(browser ? ['--mount', 'type=bind,src=' + base + '/run/browser-resolv.conf,dst=/etc/resolv.conf,readonly'] : []),
    ...(browser ? browserPolicyMounts(root, vm.browser_environment.binary) : []),
    ...identityArgs(computer),
    '-e', 'HOME=/home/kincli', '-e', 'CODEX_HOME=/home/kincli/.codex', '-e', `TZ=${vm.timezone || 'UTC'}`,
    '-e', `LANG=${vm.locale || 'en_US.UTF-8'}`, '-e', `LC_ALL=${vm.locale || 'en_US.UTF-8'}`, '-e', `KIN_VM_ID=${vm.id}`,
    ...(browser ? ['--dns', '127.0.0.1'] : ['--dns', '8.8.8.8', '--dns-opt', 'use-vc']), '-w', '/home/kincli',
    nativeAccountImage(vm, profile), ...(browser ? ['python3', '/run/kin/browser-environment.py'] :
      ['node', nativeReleaseBridge(root, vm), '/run/kin/codex-kernel.json'])]
}

// Official images already ship managed/network.json with offline extension and passkey policies.
function officialPolicyDirectory(binary) {
  if (binary?.includes('/chrome/')) return '/etc/opt/chrome/policies/managed'
  if (binary?.includes('/edge/')) return '/etc/opt/edge/policies/managed'
  return null
}

function browserPolicyMounts(root, binary) {
  const firefox = binary?.includes('/firefox/')
  const directory = officialPolicyDirectory(binary)
  const source = path.join(root, 'deploy/browser-policies', firefox ? 'firefox.json' : 'network.json')
  const targets = firefox
    ? ['/usr/lib/firefox-esr/distribution/policies.json', '/etc/firefox/policies/policies.json']
    : [directory ? directory + '/vm2api-network.json' : '/etc/chromium/policies/managed/network.json']
  return targets.flatMap(dst => ['--mount', 'type=bind,src=' + source + ',dst=' + dst + ',readonly'])
}

export function containerEnvironmentChanged(info, vm, base, profile) {
  // Docker retains its saved limits on stop/start. Replace the stopped container to drop them.
  if (profile?.account_memory_unlimited === true && info.State?.Running === false &&
      (info.HostConfig?.Memory > 0 || info.HostConfig?.MemorySwap > 0)) return true
  // Docker's existing Config.Env survives `docker start`. Updating the VM JSON
  // and /etc/timezone alone would make TZ/LANG disagree with the OS files.
  if (!Array.isArray(info?.Config?.Env)) return false
  if (info.State?.Running === false && vm.browser_environment?.schema === 1) {
    const directory = officialPolicyDirectory(vm.browser_environment.binary)
    if (directory && (info.Mounts?.some(m => m.Destination === directory + '/network.json') ||
        !info.Mounts?.some(m => m.Destination === directory + '/vm2api-network.json' && m.RW === false))) return true
  }
  const env = new Map(info.Config.Env.map((entry) => {
    const index = entry.indexOf('='); return [entry.slice(0, index), entry.slice(index + 1)]
  }))
  const locale = vm.locale || 'en_US.UTF-8', timezone = vm.timezone || 'UTC'
  if (env.get('TZ') !== timezone || env.get('LANG') !== locale || env.get('LC_ALL') !== locale) return true
  const zone = info.Mounts?.find((mount) => mount.Destination === '/etc/localtime')
  const name = info.Mounts?.find((mount) => mount.Destination === '/etc/timezone')
  return !zone || zone.Source !== timezonePath(timezone) || zone.RW !== false ||
    !name || name.Source !== path.join(base, 'run/timezone') || name.RW !== false
}

function timezonePath(timezone) {
  if (typeof timezone !== 'string' || !/^[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)*$/.test(timezone))
    throw new Error('Invalid account timezone')
  const file = path.join('/usr/share/zoneinfo', timezone)
  if (!fs.statSync(file).isFile()) throw new Error('Account timezone data is missing')
  return file
}

function identityArgs(computer) {
  if (!computer) return []
  const { dir, mac, hasMarker } = computer
  const etc = path.join(dir, 'system/etc')
  return ['--mac-address', mac,
    '-v', `${path.join(etc, 'machine-id')}:/etc/machine-id:ro`,
    '-v', `${path.join(etc, 'machine-id')}:/var/lib/dbus/machine-id:ro`,
    '-v', `${dir}:/var/lib/kin-persona:ro`,
    '-v', `${path.join(etc, 'hostname')}:/etc/hostname:ro`,
    ...(hasMarker ? ['-v', `${path.join(etc, 'kin-computer')}:/etc/kin-computer:ro`] : []),
    '-v', `${path.join(dir, 'system/dmi/id')}:/etc/kin-dmi:ro`,
    '-v', `${path.join(dir, 'system/hardware')}:/etc/kin-hardware:ro`]
}

export async function prepareAccountDirectories(root, vm) {
  const { uid, gid } = nativeAccountUid(vm)
  // Validate account parents before creating homes or changing ownership as root.
  const computer = readMountedComputer(root, vm.id)
  const base = path.join(root, 'vms', vm.id)
  const { lstat, lchown, mkdir, readdir, writeFile } = fs.promises
  const canChown = process.getuid?.() === 0
  async function own(file, current = null) {
    try {
      const stat = current ?? await lstat(file)
      // Official CLI PATH helpers are symlinks. Never follow them as host root.
      if (stat.uid !== uid || stat.gid !== gid) await lchown(file, uid, gid)
      if (stat.isDirectory()) for (const name of await readdir(file)) await own(path.join(file, name))
    } catch (error) {
      // Cache files can disappear while a browser or account process is alive.
      if (error.code !== 'ENOENT') throw error
    }
  }
  for (const name of ['run', 'cli-home', 'codex-native-home']) {
    const dir = path.join(base, name)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const stat = await lstat(dir)
    if (!stat.isDirectory()) throw new Error('Account mount root must be a real directory')
    if (name === 'cli-home') await mkdir(path.join(dir, 'workspace'), { recursive: true, mode: 0o700 })
    if (canChown) await own(dir, stat)
  }
  timezonePath(vm.timezone || 'UTC')
  await writeFile(path.join(base, 'run/timezone'), `${vm.timezone || 'UTC'}\n`, { mode: 0o644 })
  if (canChown && computer) await own(computer.dir)
}

async function inspectOwned(run, name, vm, namespace) {
  const result = await run(['docker', 'inspect', name])
  if (!result.ok) {
    if (/No such (object|container)/i.test(result.stderr || '')) return { absent: true }
    return fail('container_inspect_failed')
  }
  let info
  try { info = JSON.parse(result.stdout)[0] } catch { return fail('container_inspect_invalid') }
  const labels = info?.Config?.Labels || {}
  if (labels['vm2api.deployment'] !== namespace || labels['vm2api.account'] !== vm.id ||
      labels['vm2api.native.role'] !== NATIVE_ACCOUNT_ROLE) return fail('container_ownership_mismatch')
  return { info }
}

/** Existing running clients are never recycled implicitly, including after a health timeout. */
export async function startCodexAccountContainer(vm, root, {
  run = docker, routing = {}, writeConfig, verifyGeography = verifyNativeAccountGeography,
} = {}) {
  if (!accountNetworkAllowed(root, vm.id)) return fail('account_network_hold')
  if (codexLoginActive(root, vm.id)) return fail('login_in_progress')
  const profile = readHostDeployment(root)
  if (!profile || profile.mode !== 'active') return fail('deployment_standby')
  if (process.platform !== 'linux' && run === docker) return fail('linux_docker_host_required')
  if (vm.native_handoff_required !== false) return fail('source_handoff_required')
  const name = nativeAccountName(vm, profile)
  if (vm.browser_environment?.schema === 1) {
    const { prepareBrowserEnvironment, inspectBrowserContainer } = await import('../browser/docker-browser.mjs')
    if (!fs.existsSync(path.join(root, 'vms', vm.id, 'codex-native-home/auth.json'))) return fail('native_credentials_missing')
    try {
      await prepareBrowserEnvironment(root, vm, routing)
      return await runNativeAccountOperation(name, async () => {
        const current = JSON.parse(fs.readFileSync(path.join(root, 'vms', vm.id + '.json'), 'utf8'))
        const info = await inspectBrowserContainer(root, current)
        if (!info.State?.Running) return fail('native_container_not_running')
        if (!accountNetworkAllowed(root, vm.id)) return fail('account_network_hold')
        fs.writeFileSync(path.join(root, 'vms', vm.id, 'run/codex-enabled'), '1\n', { mode: 0o644 })
        vm.runtime = runtime(root, vm, profile, info)
        return { ok: true, action: 'started', runtime: vm.runtime }
      })
    } catch (e) { return fail(e.code || 'browser_environment_not_ready') }
  }
  return runNativeAccountOperation(name, () =>
    startNativeContainer(vm, root, profile, name, { run, routing, writeConfig, verifyGeography }))
}

async function startNativeContainer(vm, root, profile, name, { run, routing, writeConfig, verifyGeography }) {
  if (!accountNetworkAllowed(root, vm.id)) return fail('account_network_hold')
  if (codexLoginActive(root, vm.id)) return fail('login_in_progress')
  const existing = await inspectOwned(run, name, vm, profile.namespace)
  if (existing.ok === false) return existing
  const home = path.join(root, 'vms', vm.id, 'codex-native-home')
  if (!fs.existsSync(path.join(home, 'auth.json'))) return fail('native_credentials_missing')
  const configPath = path.join(root, 'vms', vm.id, 'run', 'codex-kernel.json')
  if (existing.info?.State?.Running) {
    if (containerEnvironmentChanged(existing.info, vm, path.join(root, 'vms', vm.id)))
      return fail('native_environment_requires_stopped_account')
    vm.runtime = runtime(root, vm, profile, existing.info)
    return { ok: true, action: 'already-running', runtime: vm.runtime }
  }
  const geography = await verifyGeography(vm, root)
  if (!geography?.ok) {
    console.warn('[codex-account] startup geography rejected', { vm_id: vm.id, code: geography?.code || 'native_exit_geo_unverified',
      reason:geography?.reason || 'unknown',probe_code:geography?.probe_code || null })
    return geography || fail('native_exit_geo_unverified')
  }
  // Docker daemon restarts must not bypass fresh geography verification.
  const restart = existing.info?.HostConfig?.RestartPolicy?.Name
  if (restart && restart !== 'no' && !(await run(['docker', 'update', '--restart=no', name])).ok)
    return fail('native_restart_policy_update_failed')
  // A stopped account is the only place where mutable deployment configuration is published.
  if (writeConfig) writeConfig(root, vm, { routing, allowRuntimeWrite: true })
  if (!fs.existsSync(configPath)) return fail('native_config_missing')
  await prepareAccountDirectories(root, vm)
  const image = await run(['docker', 'image', 'inspect', nativeAccountImage(vm, profile)])
  if (!image.ok) return fail('native_account_image_missing')
  if (!accountNetworkAllowed(root, vm.id)) return fail('account_network_hold')
  if (codexLoginActive(root, vm.id)) return fail('login_in_progress')
  const bridge = nativeReleaseBridge(root, vm)
  let result
  if (existing.info && (vm.hardware_restart_required === true || existing.info.Config?.Cmd?.at(-2) !== bridge ||
    existing.info.Config?.Image !== nativeAccountImage(vm, profile) ||
    containerEnvironmentChanged(existing.info, vm, path.join(root, 'vms', vm.id), profile))) {
    const backup = `${name}-previous-${existing.info.Id.slice(0, 12)}`
    const renamed = await run(['docker', 'rename', existing.info.Id, backup])
    if (!renamed.ok) return fail('native_previous_container_preserve_failed')
    result = await run(buildCodexAccountArgs(root, vm, profile, routing))
    if (!result.ok) {
      // A failed docker run can still leave a container holding the original name.
      const failed = await inspectOwned(run, name, vm, profile.namespace)
      if (failed.info) {
        if (failed.info.State?.Running || !(await run(['docker', 'rename', failed.info.Id, `${name}-failed-${failed.info.Id.slice(0, 12)}`])).ok)
          return fail('native_container_restore_failed')
      } else if (!failed.absent) return fail('native_container_restore_failed')
      const restored = await run(['docker', 'rename', existing.info.Id, name])
      return fail(restored.ok ? 'native_container_start_failed' : 'native_container_restore_failed')
    }
  } else result = await run(existing.info ? ['docker', 'start', existing.info.Id] : buildCodexAccountArgs(root, vm, profile, routing))
  if (!result.ok) return fail('native_container_start_failed')
  const observed = await inspectOwned(run, name, vm, profile.namespace)
  if (!observed.info?.State?.Running) return fail('native_container_not_running')
  if (vm.hardware_restart_required === true) {
    vm.hardware_restart_required = false
    patchVmRecord(root, vm.id, { hardware_restart_required: false })
    // The newly created container now owns the requested hostname/MAC.
  }
  vm.runtime = runtime(root, vm, profile, observed.info)
  return { ok: true, action: existing.info ? 'started' : 'created', runtime: vm.runtime }
}

function runtime(root, vm, profile, info) {
  const runDir = path.join(root, 'vms', vm.id, 'run')
  return { type: 'docker', native_namespace: profile.namespace, container: nativeAccountName(vm, profile), container_name: nativeAccountName(vm, profile),
    container_id: info.Id, pid: info.State.Pid, stopped: false, worker: 'codex',
    worker_run_dir: runDir, worker_token_file: path.join(runDir, 'internal.token'),
    codex_kernel_socket: path.join(runDir, 'codex-kernel.sock') }
}

/** Revalidate ownership before mutating a container. Explicit deletion may force removal. */
export async function manageCodexAccountContainer(action, vm, { run = docker, force = false, projectRoot } = {}) {
  if (!['stop', 'remove'].includes(action)) return fail('invalid_container_action')
  const namespace = vm?.runtime?.native_namespace ||
    (projectRoot && readHostDeployment(projectRoot)?.namespace) || process.env.KIN_VM_PREFIX
  if (!namespace) return force ? fail('native_container_namespace_missing') : { ok: true, action: 'absent' }
  const name = nativeAccountName(vm, { namespace })
  return runNativeAccountOperation(name, async () => {
    const existing = await inspectOwned(run, name, vm, namespace)
    if (existing.ok === false) return existing
    if (existing.absent) return { ok: true, action: 'absent' }
    if (action === 'remove' && existing.info.State?.Running && !force) return fail('native_account_requires_stop')
    if (action === 'stop' && !existing.info.State?.Running) return { ok: true, action: 'already-stopped' }
    const id = existing.info.Id
    const args = action === 'stop' ? ['docker', 'stop', '-t', '30', id] :
      ['docker', 'rm', ...(force ? ['-f'] : []), id]
    const result = await run(args)
    if (!result.ok && !(action === 'remove' && force && isMissingContainerMessage(result.stderr)))
      return fail('native_container_' + action + '_failed')
    vm.runtime = { ...vm.runtime, pid: null, stopped: true }
    return { ok: true, action: action === 'stop' ? 'stopped' : 'removed', runtime: vm.runtime }
  })
}
