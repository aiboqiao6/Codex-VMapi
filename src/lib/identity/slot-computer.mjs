/** One persistent, locally provisioned Docker identity per account. */
import fs from 'node:fs'
import path from 'node:path'
import { runtimeKind } from '../vm/runtime-kind.mjs'
import { atomicWriteJson, isValidVmId } from '../vm/vm-file.mjs'
import { generateWorkstationFingerprint, HOSTNAME_RE, MACHINE_ID_RE } from './workstation-fingerprint.mjs'
import { newContainerFiles } from './container-hardware.mjs'

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/

export function fingerprintDir(projectRoot, vmId) {
  if (typeof projectRoot !== 'string' || !projectRoot || typeof vmId !== 'string' || !isValidVmId(vmId))
    throw new TypeError('Invalid project root or account id')
  return path.join(projectRoot, 'vms', vmId, 'kvm', 'fingerprint')
}

function realDirectory(dir, optional = false) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: !optional })
  if (!stat) return false
  if (!stat.isDirectory()) throw new Error('设备资料路径必须是普通目录')
  return true
}

function readField(dir, file) {
  const target = path.join(dir, file)
  if (!fs.lstatSync(target).isFile()) throw new Error('设备资料必须是普通文件')
  return fs.readFileSync(target, 'utf8').trim()
}

// Older accounts may not have all editable fields. Never regenerate an established identity.
function containerComputer(dir) {
  for (const sub of ['system', 'system/etc', 'system/hardware', 'system/dmi', 'system/dmi/id'])
    realDirectory(path.join(dir, sub))
  const hostname = readField(dir, 'system/etc/hostname')
  const guest_machine_id = readField(dir, 'system/etc/machine-id').toLowerCase()
  const mac = readField(dir, 'system/hardware/mac').toLowerCase()
  if (!HOSTNAME_RE.test(hostname) || !MACHINE_ID_RE.test(guest_machine_id) || !MAC_RE.test(mac))
    throw new Error('设备资料格式无效')
  return { hostname, guest_machine_id, mac, dir, kvm: false }
}

/** Read without provisioning. A partial directory must not turn into empty Docker bind sources. */
export function readMountedComputer(projectRoot, vmId) {
  const dir = fingerprintDir(projectRoot, vmId)
  let parent = projectRoot
  for (const part of ['vms', vmId, 'kvm', 'fingerprint']) {
    parent = path.join(parent, part)
    if (!realDirectory(parent, true)) return null
  }
  const computer = containerComputer(dir)
  const marker = fs.lstatSync(path.join(dir, 'system/etc/kin-computer'), { throwIfNoEntry: false })
  if (marker && !marker.isFile() && !marker.isDirectory()) throw new Error('设备资料挂载源无效')
  return { ...computer, hasMarker: !!marker }
}

function publishComputer(dir, vm) {
  const stage = fs.mkdtempSync(path.join(path.dirname(dir), '.fingerprint-'))
  try {
    for (const [file, value] of Object.entries(newContainerFiles(vm))) {
      const target = path.join(stage, file)
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
      fs.writeFileSync(target, String(value) + '\n', { flag: 'wx', mode: 0o600 })
    }
    const checked = containerComputer(stage)
    try {
      // Same filesystem. Linux and macOS cannot rename over a populated directory.
      fs.renameSync(stage, dir)
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
      realDirectory(dir)
      return { ...containerComputer(dir), created: false }
    }
    return { ...checked, dir, created: true }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

export function ensureSlotComputer(projectRoot, vm) {
  const dir = fingerprintDir(projectRoot, vm?.id)
  runtimeKind(vm)
  try {
    let parent = projectRoot
    for (const part of ['vms', vm.id, 'kvm']) {
      parent = path.join(parent, part)
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
      realDirectory(parent)
    }
    if (realDirectory(dir, true) && fs.readdirSync(dir).length) return { ...containerComputer(dir), created: false }
    return publishComputer(dir, vm)
  } catch (cause) {
    const error = new Error('无法初始化账号设备资料，请检查目录权限和文件完整性。', { cause })
    error.code = 'computer_create_failed'
    throw error
  }
}

/** Control-plane device_id plus the computer hostname and machine-id. */
export function assignComputerFingerprint(projectRoot, vm, { taken, now } = {}) {
  const computer = ensureSlotComputer(projectRoot, vm)
  if (taken?.hostname?.has(computer.hostname) || taken?.guest_machine_id?.has(computer.guest_machine_id)) {
    throw new Error('workstation fingerprint collision')
  }
  const generated = generateWorkstationFingerprint(vm, { taken, now })
  return {
    ...generated,
    hostname: computer.hostname,
    guest_machine_id: computer.guest_machine_id,
  }
}

/** Point the slot record at the computer. Does not touch device_id. */
export function rememberComputer(projectRoot, vm, computer) {
  if (!computer?.hostname || !vm?.id) return false
  const fp = vm.fingerprint && typeof vm.fingerprint === 'object' ? vm.fingerprint : {}
  const same =
    fp.hostname === computer.hostname &&
    String(fp.guest_machine_id || '')
      .trim()
      .toLowerCase() === computer.guest_machine_id
  if (same) return false
  vm.fingerprint = {
    ...fp,
    hostname: computer.hostname,
    guest_machine_id: computer.guest_machine_id,
  }
  const vmPath = path.join(projectRoot, 'vms', `${vm.id}.json`)
  if (!fs.existsSync(vmPath)) return true
  const disk = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
  disk.fingerprint = {
    ...(disk.fingerprint && typeof disk.fingerprint === 'object' ? disk.fingerprint : {}),
    hostname: computer.hostname,
    guest_machine_id: computer.guest_machine_id,
  }
  disk.updated_at = new Date().toISOString()
  atomicWriteJson(vmPath, disk, { mode: 0o600 })
  return true
}
