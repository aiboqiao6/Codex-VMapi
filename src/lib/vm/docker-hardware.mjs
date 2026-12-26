import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isValidVmId } from './vm-file.mjs'
import { getVm, patchVmRecord } from './vm-registry.mjs'
import { nativeAccountName, runNativeAccountOperation, NATIVE_ACCOUNT_ROLE } from './codex-account-container.mjs'
import { readHostDeployment } from '../core/host-deployment.mjs'
import { codexLoginActive } from '../transport/codex-login-lock.mjs'

const exec = promisify(execFile)

async function runDocker(args) {
  const { stdout } = await exec('docker', args, { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
  return stdout
}

async function setContainerCpuQuota(pid, id, cpus) {
  if (!Number.isSafeInteger(pid) || pid < 2) throw fail(409, '无法确认账号容器进程')
  const membership = await fs.promises.readFile(`/proc/${pid}/cgroup`, 'utf8')
  const group = membership.split('\n').find(line => line.startsWith('0::/'))?.slice(3)
  if (!group || path.posix.normalize(group) !== group ||
      ![id, `docker-${id}.scope`].includes(path.posix.basename(group)))
    throw fail(409, '无法确认账号容器的资源控制组')
  const file = path.join('/sys/fs/cgroup', group, 'cpu.max')
  const previous = (await fs.promises.readFile(file, 'utf8')).trim()
  const period = Number(/^(?:max|\d+) (\d+)$/.exec(previous)?.[1])
  if (!Number.isSafeInteger(period) || period < 1000) throw fail(409, '无法读取容器 CPU 配额')
  const quota = cpus === 0 ? 'max' : Math.max(1000, Math.round(cpus * period))
  await fs.promises.writeFile(file, `${quota} ${period}\n`)
  return () => fs.promises.writeFile(file, `${previous}\n`)
}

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
const fail = (status, message) => Object.assign(new Error(message), { status })
const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
export function validateDockerHardware(body) {
  if (!object(body) || Object.keys(body).some(k => !['resources','identity'].includes(k))) throw fail(400, '硬件配置参数无效')
  const result = { resources: {}, identity: {} }
  if (body.resources !== undefined) {
    if (!object(body.resources)) throw fail(400, '资源配置必须是对象')
    for (const [key,value] of Object.entries(body.resources)) {
      if (key === 'memory') {
        if (typeof value !== 'string' || !/^(?:[1-9]\d*)(?:m|g)$/.test(value)) throw fail(400, '内存格式应为 512m 或 2g')
        const mib = parseInt(value) * (value.endsWith('g') ? 1024 : 1)
        if (mib < 256 || mib > 131072) throw fail(400, '内存必须在 256 MiB 至 128 GiB 之间')
      } else if (key === 'docker_cpus') {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 16 || (value > 0 && value < 0.01)) throw fail(400, 'CPU 配额必须是 0（不限）或 0.01 至 16')
      } else throw fail(400, '不支持的资源字段；本机目录挂载不提供每账号磁盘容量配额')
      result.resources[key] = value
    }
  }
  if (body.identity !== undefined) {
    if (!object(body.identity)) throw fail(400, '设备资料必须是对象')
    for (const [key,value] of Object.entries(body.identity)) {
      if (!Object.hasOwn(HARDWARE_FIELDS,key) || typeof value !== 'string' || value.length > 128 || /[\x00-\x1f\x7f]/.test(value)) throw fail(400, '设备资料字段无效')
      if (key === 'hostname' && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) throw fail(400, '主机名必须由小写字母、数字或连字符组成')
      if (key === 'machine_id' && !/^[a-f0-9]{32}$/.test(value)) throw fail(400, 'machine-id 必须为 32 位小写十六进制')
      if (key === 'mac' && (!/^([a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(value) || (parseInt(value.slice(0,2),16)&1))) throw fail(400, 'MAC 地址必须是单播地址')
      if (key === 'product_uuid' && value && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) throw fail(400, '设备 UUID 无效')
      if (['logical_cpus','physical_cores','ram_gb'].includes(key) && (!/^\d+$/.test(value) || Number(value)<1 || Number(value)>4096)) throw fail(400, '设备核心数和内存必须为 1 至 4096 的整数')
      result.identity[key] = value.trim()
    }
  }
  return result
}
const baseOf = (root,id) => {
  if (!isValidVmId(id)) throw fail(400,'账号 ID 无效')
  // Historical directory name retained to preserve existing bind mounts and identities.
  return path.join(root,'vms',id,'kvm/fingerprint')
}

function readIdentityField(base, key) {
  try { return fs.readFileSync(path.join(base, HARDWARE_FIELDS[key][0]), 'utf8').trim() }
  catch (error) { if (error.code !== 'ENOENT') throw error; return '' }
}

export function readDockerHardware(root, vm, profile = readHostDeployment(root)) {
  const base = baseOf(root, vm.id)
  const identity = Object.fromEntries(Object.keys(HARDWARE_FIELDS).map(key => [key, readIdentityField(base, key)]))
  const unlimited = profile?.account_memory_unlimited === true
  return { resources: {
    ...(unlimited ? {} : { memory: vm.machine?.memory || '512m' }),
    docker_cpus: vm.machine?.docker_cpus || 0,
  }, ...(unlimited ? { memory_unlimited: true } : {}), identity,
    restart_required: vm.hardware_restart_required === true }
}

function assertUniqueIdentity(root, vm, identity, previous) {
  const keys = ['hostname', 'machine_id', 'mac', 'product_uuid']
    .filter(key => identity[key] && identity[key] !== previous[key])
  if (!keys.length) return
  for (const name of fs.readdirSync(path.join(root, 'vms'))) {
    if (!/^vm-.*\.json$/.test(name) || name === vm.id + '.json') continue
    const other = JSON.parse(fs.readFileSync(path.join(root, 'vms', name), 'utf8'))
    const base = baseOf(root, other.id)
    for (const key of keys) {
      if (readIdentityField(base, key).toLowerCase() === identity[key].toLowerCase())
        throw fail(409, '设备身份与另一个账号重复，请使用不同的值')
    }
  }
}

/** Order live resource edits with the account's container lifecycle operations. */
export async function applyDockerHardware(root, vm, body,
  { run = runDocker, persist = patchVmRecord, updateCpuQuota = setContainerCpuQuota } = {}) {
  const changes = validateDockerHardware(body)
  const base = baseOf(root, vm.id)
  const profile = readHostDeployment(root)
  if (profile?.account_memory_unlimited === true) delete changes.resources.memory
  const name = profile ? nativeAccountName(vm, profile) : null
  return runNativeAccountOperation(name || base, () => {
    const current = persist === patchVmRecord ? getVm(root, vm.id) : vm
    if (!current) throw fail(404, '账号不存在')
    return updateDockerHardware(root, current, changes, { base, name, profile, run, persist, updateCpuQuota })
  })
}

/** Write mounted files in place to preserve their inodes. */
async function updateDockerHardware(root, vm, { resources, identity }, { base, name, profile, run, persist, updateCpuQuota }) {
  if (vm.node_id || vm.codex_backend !== 'official_native') throw fail(409, '仅支持本机官方 Docker 账号')
  if (codexLoginActive(root, vm.id)) throw fail(409, '账号正在授权，请完成或取消授权后再修改设备信息')
  const previous = readDockerHardware(root, vm, profile)
  const running = vm.status === 'running'
  const liveUpdate = running && Object.keys(resources).length > 0
  if (liveUpdate && !name) throw fail(409, '缺少 Docker 宿主配置')
  assertUniqueIdentity(root, vm, identity, previous.identity)
  const files=[]
  for(const [key,value] of Object.entries(identity)) {
    const file=path.join(base,HARDWARE_FIELDS[key][0]);let old
    try { const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw fail(409,'设备资料必须是普通文件');old=fs.readFileSync(file) }
    catch(error) { if(error.code==='ENOENT')throw fail(409,'设备资料尚未初始化，请重新创建账号');throw error }
    files.push({file,old,value:Buffer.from(value+'\n')})
  }
  if(identity.ram_gb !== undefined) {
    const file=path.join(base,'system/hardware/ram_bytes');const stat=fs.lstatSync(file)
    if(!stat.isFile()||stat.isSymbolicLink())throw fail(409,'设备内存资料文件无效')
    files.push({file,old:fs.readFileSync(file),value:Buffer.from(String(Number(identity.ram_gb)*1073741824)+'\n')})
  }
  let containerId
  let cpuCgroupPid
  let rollbackResources
  if (liveUpdate) {
    const info = JSON.parse(await run(['inspect', name]))[0]
    const labels = info?.Config?.Labels
    if (!info?.State?.Running || !/^[a-f0-9]{64}$/.test(info.Id) || labels?.['vm2api.account'] !== vm.id ||
        labels['vm2api.deployment'] !== profile.namespace || labels['vm2api.native.role'] !== NATIVE_ACCOUNT_ROLE)
      throw fail(409, '无法确认正在运行的账号容器归属')
    containerId = info.Id
    // Docker re-applies its saved memory limits even on CPU-only updates.
    if (profile.account_memory_unlimited === true && resources.docker_cpus !== undefined &&
        (info.HostConfig.Memory > 0 || info.HostConfig.MemorySwap > 0)) {
      cpuCgroupPid = info.State.Pid
      if (!Number.isSafeInteger(cpuCgroupPid) || cpuCgroupPid < 2) throw fail(409, '无法确认账号容器进程')
    }
    rollbackResources = {
      ...(resources.memory !== undefined ? { memory: Math.floor(info.HostConfig.Memory / 1048576) + 'm' } : {}),
      ...(resources.docker_cpus !== undefined ? { docker_cpus: info.HostConfig.NanoCpus / 1e9 } : {}),
    }
  }
  const update = (values) => {
    const args = ['update']
    if (values.memory) args.push('--memory', values.memory, '--memory-swap', values.memory)
    if (values.docker_cpus !== undefined) args.push('--cpus', String(values.docker_cpus))
    return run([...args, containerId])
  }
  const written = []
  let rollbackUpdate
  try {
    if (liveUpdate) {
      if (cpuCgroupPid) {
        rollbackUpdate = await updateCpuQuota(cpuCgroupPid, containerId, resources.docker_cpus)
      } else {
        await update(resources)
        rollbackUpdate = () => update(rollbackResources)
      }
      // Another account may have claimed the same identity while Docker was busy.
      assertUniqueIdentity(root, vm, identity, previous.identity)
    }
    for (const file of files) {
      written.push(file)
      fs.writeFileSync(file.file, file.value)
    }
    const needsRestart=Object.keys(identity).some(k=>['hostname','mac','machine_id'].includes(k)&&identity[k]!==previous.identity[k]) ||
      (!running && Object.keys(resources).some(k=>resources[k]!==previous.resources[k]))
    const record=persist(root,vm.id, current=>({
      machine:{...(current.machine||{}),...resources},
      fingerprint:{...(current.fingerprint||{}),...(identity.hostname?{hostname:identity.hostname}:{}),...(identity.machine_id?{guest_machine_id:identity.machine_id}:{})},
      hardware_profile:{...(current.hardware_profile||{}),...identity},
      hardware_restart_required:current.hardware_restart_required===true||needsRestart,
    }))
    if(!record)throw fail(404,'账号不存在')
    return readDockerHardware(root, record, profile)
  }catch(error){
    for (const file of written) {
      try { fs.writeFileSync(file.file, file.old) }
      catch (rollback) { console.error('[hardware] file rollback failed', { vm_id: vm.id, code: rollback.code }) }
    }
    if (rollbackUpdate) {
      try { await rollbackUpdate() }
      catch (rollback) { console.error('[hardware] resource rollback failed', { vm_id: vm.id, code: rollback.code }) }
    }
    throw error
  }
}
