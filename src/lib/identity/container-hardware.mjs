import { randomBytes, randomUUID } from 'node:crypto'
import { WORKSTATION_SKUS, workstationSkuId } from './workstation-profile.mjs'

// Shared by first-time provisioning and the hardware editor. Paths are also used by Docker bind mounts.
export const HARDWARE_FIELDS = Object.freeze({
  hostname: ['system/etc/hostname', '主机名'],
  machine_id: ['system/etc/machine-id', 'machine-id'],
  mac: ['system/hardware/mac', 'MAC 地址'],
  cpu_brand: ['system/hardware/cpu_brand', 'CPU 名称'],
  logical_cpus: ['system/hardware/logical_cpus', '逻辑 CPU 数'],
  physical_cores: ['system/hardware/physical_cores', '物理核心数'],
  ram_gb: ['system/hardware/ram_gb', '设备内存 GB'],
  disk_model: ['system/hardware/disk_model', '磁盘型号'],
  disk_serial: ['system/hardware/disk_serial', '磁盘序列号'],
  sys_vendor: ['system/dmi/id/sys_vendor', '设备厂商'],
  product_name: ['system/dmi/id/product_name', '设备型号'],
  product_serial: ['system/dmi/id/product_serial', '设备序列号'],
  product_uuid: ['system/dmi/id/product_uuid', '设备 UUID'],
  board_vendor: ['system/dmi/id/board_vendor', '主板厂商'],
  board_name: ['system/dmi/id/board_name', '主板型号'],
  bios_vendor: ['system/dmi/id/bios_vendor', 'BIOS 厂商'],
  bios_version: ['system/dmi/id/bios_version', 'BIOS 版本'],
})

function localMac() {
  const bytes = randomBytes(6)
  bytes[0] = (bytes[0] & 0xfc) | 0x02 // Locally administered, unicast.
  return bytes.toString('hex').match(/../g).join(':')
}

export function newDeviceIdentifiers() {
  return {
    hostname: 'desktop-' + randomBytes(8).toString('hex'),
    machine_id: randomUUID().replaceAll('-', ''),
    mac: localMac(),
    disk_serial: randomBytes(10).toString('hex'),
    product_serial: randomBytes(8).toString('hex'),
    product_uuid: randomUUID(),
  }
}

/** Virtual device metadata is separate from Docker's live CPU and memory quotas. */
export function newContainerFiles(vm) {
  const sku = WORKSTATION_SKUS[workstationSkuId(vm)]
  const identity = {
    ...newDeviceIdentifiers(),
    cpu_brand: 'Virtual CPU (' + process.arch + ')',
    logical_cpus: sku.cpus,
    physical_cores: sku.cpus,
    ram_gb: sku.memory_bytes / 2 ** 30,
    disk_model: 'Virtual Disk',
    sys_vendor: 'Codex-VMapi',
    product_name: 'Docker Container',
    board_vendor: 'Codex-VMapi',
    board_name: 'Virtual Board',
    bios_vendor: 'Codex-VMapi',
    bios_version: '1.0',
  }
  const files = {
    'system/etc/kin-computer': 'Codex-VMapi',
    'system/hardware/ram_bytes': sku.memory_bytes,
    'system/dmi/id/product_family': 'Container',
    'system/dmi/id/product_version': '1.0',
  }
  for (const [key, [file]] of Object.entries(HARDWARE_FIELDS)) {
    if (identity[key] == null) throw new Error('Missing container field: ' + key)
    files[file] = identity[key]
  }
  return files
}
