import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isValidVmId } from '../vm/vm-file.mjs'

export const OFFICIAL_BRIDGE_FILES = ['codex-native-server.mjs', 'codex-app-server-rpc.mjs',
  'codex-app-server-host.mjs', 'codex-app-server-contract.mjs']

function releaseRecord(root) {
  let release
  try { release = JSON.parse(fs.readFileSync(path.join(root, '.runtime/native-client-release.json'), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (release.schema !== 2 || !/^[a-f0-9]{64}$/.test(release.id) || !/^[a-f0-9]{64}$/.test(release.sha256) ||
    release.package_files?.['bin/codex'] !== release.sha256)
    throw new Error('Unmodified official Codex package release is required')
  return release
}

function verify(file, expected) {
  if (!/^[a-f0-9]{64}$/.test(expected || '') || !fs.lstatSync(file).isFile()) throw new Error('Invalid official release file')
  const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(1024 * 1024), fd = fs.openSync(file, 'r')
  try { let bytes; while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, bytes)) }
  finally { fs.closeSync(fd) }
  if (hash.digest('hex') !== expected) throw new Error('Official client release checksum mismatch')
}

function packageEntries(release) {
  return Object.entries(release.package_files).map(([relative, expected]) => {
    if (path.isAbsolute(relative) || relative.split('/').some((p) => !p || p === '..' || p === '.'))
      throw new Error('Invalid official package resource path')
    return [`package/${relative}`, expected]
  })
}

/** Provision post-deployment accounts offline; publish only a fully verified release. */
function accountRelease(root, vm, release) {
  const destination = path.join(root, 'vms', vm.id, 'cli-home/.kin/official-codex', release.id)
  try { fs.lstatSync(destination); return destination }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const entries = [...packageEntries(release), ...OFFICIAL_BRIDGE_FILES.map((name) => [name, release.bridge_files?.[name]])]
  const parent = path.dirname(destination)
  fs.mkdirSync(parent, { recursive: true, mode: 0o755 })
  // systemd uses UMask=0077; public executable directories need explicit traversal bits.
  for (const directory of [path.dirname(parent), parent]) fs.chmodSync(directory, 0o755)
  const stage = fs.mkdtempSync(path.join(parent, '.install-'))
  try {
    fs.chmodSync(stage, 0o755)
    for (const [relative, expected] of entries) {
      const source = relative.startsWith('package/')
        ? path.join(root, 'bin/official-codex', release.sha256, relative)
        : path.join(root, 'src/lib/transport', relative)
      verify(source, expected)
      const target = path.join(stage, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 })
      for (let directory = path.dirname(target); directory !== stage; directory = path.dirname(directory))
        fs.chmodSync(directory, 0o755)
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL)
      fs.chmodSync(target, relative.startsWith('package/bin/') ? 0o755 : 0o644)
      verify(target, expected)
    }
    fs.accessSync(path.join(stage, 'package/bin/codex'), fs.constants.X_OK)
    fs.renameSync(stage, destination)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
  return destination
}

/** Complete local account provisioning before exposing the account to login/start routes. */
export function installNativeAccountRelease(root, vm) {
  if (vm?.codex_backend !== 'official_native' || vm.node_id) return
  nativeReleaseBinary(root, vm, { allowRuntimeWrite: true })
  nativeReleaseBridge(root, vm)
}

/** Verify every helper/resource as well as bin/codex. Old patched samplers are never a fallback. */
export function nativeReleaseBinary(root, vm, { configPath, allowRuntimeWrite = false } = {}) {
  if (!isValidVmId(vm?.id)) throw new TypeError('Invalid official client account id')
  if (vm.status === 'running' && !allowRuntimeWrite && configPath && fs.existsSync(configPath))
    return JSON.parse(fs.readFileSync(configPath, 'utf8')).native_binary

  const release = releaseRecord(root)
  if (!release) return '/opt/official-codex/bin/codex'
  const base = accountRelease(root, vm, release)
  for (const [relative, expected] of packageEntries(release)) {
    verify(path.join(base, relative), expected)
  }
  fs.accessSync(path.join(base, 'package/bin/codex'), fs.constants.X_OK)
  return `/home/kincli/.kin/official-codex/${release.id}/package/bin/codex`
}

/** The bridge travels with the client so existing account images can use the updated IPC adapter. */
export function nativeReleaseBridge(root, vm) {
  if (!isValidVmId(vm?.id)) throw new TypeError('Invalid official client account id')
  const release = releaseRecord(root)
  if (!release) return '/opt/codex-bridge/codex-native-server.mjs'
  const base = accountRelease(root, vm, release)
  for (const filename of OFFICIAL_BRIDGE_FILES)
    verify(path.join(base, filename), release.bridge_files?.[filename])
  return `/home/kincli/.kin/official-codex/${release.id}/codex-native-server.mjs`
}
