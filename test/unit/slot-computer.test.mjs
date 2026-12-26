import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HARDWARE_FIELDS, readDockerHardware, validateDockerHardware } from '../../src/lib/vm/docker-hardware.mjs'
import { buildCodexAccountArgs, prepareAccountDirectories } from '../../src/lib/vm/codex-account-container.mjs'
import { readGuestIdentity } from '../../src/lib/vm/guest-identity-reader.mjs'
import { RFC4122_UUID_RE } from '../../src/lib/identity/rfc4122-uuid.mjs'
import { DEVICE_ID_RE, HOSTNAME_RE, MACHINE_ID_RE } from '../../src/lib/identity/workstation-fingerprint.mjs'
import { assignComputerFingerprint, ensureSlotComputer } from '../../src/lib/identity/slot-computer.mjs'

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vmapi-identity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('standalone identity initializes every hardware editor field and all Docker bind sources', (t) => {
  const root = temporaryRoot(t)
  const vm = { id: 'vm-01', codex_backend: 'official_native' }
  vm.fingerprint = assignComputerFingerprint(root, vm)
  const { identity } = readDockerHardware(root, vm)
  assert.match(vm.fingerprint.device_id, DEVICE_ID_RE)
  assert.equal(identity.machine_id, vm.fingerprint.guest_machine_id)
  assert.equal(identity.hostname, vm.fingerprint.hostname)
  for (const key of Object.keys(HARDWARE_FIELDS)) assert.ok(identity[key], key)
  assert.deepEqual(validateDockerHardware({ identity }).identity, identity)
  assert.match(identity.product_uuid, RFC4122_UUID_RE)
  assert.equal(parseInt(identity.mac, 16) & 3, 2)
  const { dir } = ensureSlotComputer(root, vm)
  assert.equal(Number(fs.readFileSync(path.join(dir, 'system/hardware/ram_bytes'))), identity.ram_gb * 2 ** 30)
  const args = buildCodexAccountArgs(root, vm, { namespace: 'vmapi-test', account_image: 'local' })
  assert.equal(args[args.indexOf('--mac-address') + 1], identity.mac)
  const mounts = args.filter((_, i) => args[i - 1] === '-v')
  assert.equal(mounts.length, 7)
  for (const mount of mounts) {
    const [source, , mode] = mount.split(':')
    assert.equal(mode, 'ro')
    assert.ok(fs.existsSync(source), source)
  }
  const vm2 = { id: 'vm-02' }
  assignComputerFingerprint(root, vm2)
  const other = readDockerHardware(root, vm2)
  for (const key of ['hostname', 'machine_id', 'mac', 'product_uuid', 'product_serial', 'disk_serial'])
    assert.notEqual(identity[key], other.identity[key], key)
})

test('guest reader and hardware editor agree on generated fields without cgroup overrides', async (t) => {
  const root = temporaryRoot(t)
  const vm = { id: 'vm-04', runtime: { type: 'docker' } }
  const { dir } = ensureSlotComputer(root, vm)
  const { identity } = readDockerHardware(root, vm)
  const result = await readGuestIdentity({ vmId: vm.id, vm }, '', {
    run: (_command, args, opts) =>
      promisify(execFile)('sh', ['-c', args.at(-1)], {
        ...opts,
        env: {
          PATH: process.env.PATH,
          KIN_HW_DIR: path.join(dir, 'system/hardware'),
          KIN_DMI_DIR: path.join(dir, 'system/dmi/id'),
          KIN_CGROUP_DIR: root,
        },
      }),
  })
  assert.equal(result.ok, true)
  const hw = result.body.identity.hardware
  assert.equal(hw.cpu_model, identity.cpu_brand)
  assert.equal(hw.cpu_cores, Number(identity.logical_cpus))
  assert.equal(hw.memory_bytes, identity.ram_gb * 2 ** 30)
  assert.equal(hw.mac, identity.mac)
  assert.equal(hw.dmi.uuid, identity.product_uuid)
  assert.equal(hw.dmi.serial, identity.product_serial)
  assert.equal(hw.dmi.manufacturer, identity.sys_vendor)
  assert.equal(hw.dmi.product, identity.product_name)
})

test('existing hardware survives upgrades, invalid paths and incomplete profiles are never overwritten', async (t) => {
  const root = temporaryRoot(t)
  const vm = { id: 'vm-old' }
  const base = path.join(root, 'vms/vm-old/kvm/fingerprint/system')
  for (const folder of ['etc', 'hardware', 'dmi/id']) fs.mkdirSync(path.join(base, folder), { recursive: true })
  fs.writeFileSync(path.join(base, 'etc/hostname'), 'legacy-host\n')
  fs.writeFileSync(path.join(base, 'etc/machine-id'), 'b'.repeat(32))
  fs.writeFileSync(path.join(base, 'hardware/mac'), '02:12:34:56:78:90')
  const old = ensureSlotComputer(root, vm)
  assert.equal(old.created, false)
  assert.equal(old.hostname, 'legacy-host')
  const command = () => buildCodexAccountArgs(root, vm, { namespace: 'vmapi-test', account_image: 'local' })
  const args = command()
  assert.equal(args[args.indexOf('--hostname') + 1], old.hostname)
  for (const source of args.filter((_, i) => args[i - 1] === '-v')) assert.ok(fs.existsSync(source.split(':')[0]))
  fs.symlinkSync('hostname', path.join(base, 'etc/kin-computer'))
  assert.throws(command)
  fs.unlinkSync(path.join(base, 'etc/kin-computer'))
  fs.renameSync(path.join(base, 'etc/machine-id'), path.join(base, 'etc/backup'))
  assert.throws(command)
  fs.renameSync(path.join(base, 'etc/backup'), path.join(base, 'etc/machine-id'))
  fs.writeFileSync(path.join(base, 'hardware/mac'), 'invalid')
  assert.throws(() => ensureSlotComputer(root, vm), { code: 'computer_create_failed' })
  assert.equal(fs.readFileSync(path.join(base, 'hardware/mac'), 'utf8'), 'invalid')
  assert.throws(() => ensureSlotComputer(root, { id: '../outside' }))
  fs.symlinkSync(root, path.join(root, 'vms/vm-link'))
  assert.throws(() => ensureSlotComputer(root, { id: 'vm-link' }))
  await assert.rejects(prepareAccountDirectories(root, { id: 'vm-link' }))
  assert.ok(!fs.existsSync(path.join(root, 'cli-home')))
  assert.ok(!fs.existsSync(path.join(root, 'kvm')))
})

test('concurrent processes publish one complete identity without a helper executable', async (t) => {
  const root = temporaryRoot(t)
  const source = new URL('../../src/lib/identity/slot-computer.mjs', import.meta.url)
  const program = `import {ensureSlotComputer} from '${source}';
    console.log(JSON.stringify(ensureSlotComputer(process.argv[1], {id:'vm-03'})))`
  const results = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, root], {
        env: { PATH: '', KIN_COMPUTER_BIN: path.join(root, 'missing') },
      })
      return JSON.parse(stdout)
    }),
  )
  assert.equal(results.filter((x) => x.created).length, 1)
  for (const result of results) assert.deepEqual({ ...result, created: false }, { ...results[0], created: false })
  assert.deepEqual(fs.readdirSync(path.dirname(results[0].dir)), ['fingerprint'])
})

test('container computer prepare is stable and exposes mac plus dmi', (t) => {
  const root = temporaryRoot(t)
  const vm = { id: 'vm-os-1', kernel: 'ubuntu-24.04', runtime: { type: 'docker' } }
  const first = ensureSlotComputer(root, vm)
  const second = ensureSlotComputer(root, vm)
  assert.equal(first.created, true)
  assert.equal(second.created, false)
  assert.equal(second.hostname, first.hostname)
  assert.match(first.hostname, HOSTNAME_RE)
  assert.doesNotMatch(first.hostname, /^[a-z]+-[0-9a-f]{4}$/)
  assert.match(first.guest_machine_id, MACHINE_ID_RE)
  assert.match(first.mac, /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/)
  assert.equal(fs.statSync(path.join(first.dir, 'system', 'dmi', 'id')).isDirectory(), true)
  assert.equal(
    fs
      .readFileSync(path.join(first.dir, 'system', 'hardware', 'mac'), 'utf8')
      .trim()
      .toLowerCase(),
    first.mac,
  )
})
