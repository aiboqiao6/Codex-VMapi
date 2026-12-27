import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { slotHasBoundProxy } from '../../src/lib/pool/schedule-eligibility.mjs'
import {
  adoptVmProxyBinding,
  bindVmProxy,
  getVm,
  patchVmRecord,
  repairVmProxyCliEnabled,
} from '../../src/lib/vm/vm-registry.mjs'

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kin-332-'))
}

function writeVm(root, rec) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${rec.id}.json`)
  fs.writeFileSync(file, JSON.stringify(rec, null, 2))
  return file
}

const SOCKS = {
  id: 'px-1',
  host: '10.0.0.9',
  port: 1080,
  scheme: 'socks5',
  url: 'socks5://10.0.0.9:1080',
}

function boundSlot(extra = {}) {
  return {
    id: 'vm-01',
    name: 'slot',
    status: 'running',
    schedulable: true,
    schedule_disabled_reason: null,
    proxy_cli_enabled: false,
    proxy: { ...SOCKS },
    platform: 'openai', codex: {},
    policy: { maxConcurrency: 2, weight: 1 },
    ...extra,
  }
}

test('bindVmProxy turns proxy_cli_enabled on, unbind turns it off', () => {
  const root = tmpRoot()
  try {
    writeVm(root, boundSlot({ proxy: null, proxy_cli_enabled: false }))
    bindVmProxy(root, 'vm-01', SOCKS)
    const bound = getVm(root, 'vm-01')
    assert.equal(bound.proxy_cli_enabled, true)
    assert.equal(bound.proxy.id, 'px-1')
    assert.equal(slotHasBoundProxy(bound), true)
    bindVmProxy(root, 'vm-01', null)
    const unbound = getVm(root, 'vm-01')
    assert.equal(unbound.proxy_cli_enabled, false)
    assert.equal(unbound.proxy, null)
    assert.equal(slotHasBoundProxy(unbound), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('rebind of the same exit heals a stale false flag', () => {
  const root = tmpRoot()
  try {
    writeVm(root, boundSlot())
    bindVmProxy(root, 'vm-01', SOCKS)
    const vm = getVm(root, 'vm-01')
    assert.equal(vm.proxy_cli_enabled, true)
    assert.equal(slotHasBoundProxy(vm), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('patchVmRecord after bind keeps proxy_cli_enabled', () => {
  const root = tmpRoot()
  try {
    writeVm(root, boundSlot({ proxy: null }))
    const snapshot = getVm(root, 'vm-01')
    bindVmProxy(root, 'vm-01', SOCKS)
    snapshot.status = 'running'
    const written = patchVmRecord(root, 'vm-01', { status: 'running' })
    assert.equal(written.proxy_cli_enabled, true)
    assert.equal(written.proxy.id, 'px-1')
    assert.equal(getVm(root, 'vm-01').proxy_cli_enabled, true)
    adoptVmProxyBinding(snapshot, written)
    assert.equal(snapshot.proxy_cli_enabled, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('repair heals bound-but-false and unbound-but-true slots', () => {
  const root = tmpRoot()
  try {
    writeVm(root, boundSlot({ id: 'vm-01' }))
    writeVm(root, boundSlot({ id: 'vm-02', proxy: null, proxy_cli_enabled: true }))
    writeVm(root, boundSlot({ id: 'vm-03', proxy_cli_enabled: true }))
    const repaired = repairVmProxyCliEnabled(root)
    assert.deepEqual(repaired.sort(), ['vm-01', 'vm-02'])
    assert.equal(getVm(root, 'vm-01').proxy_cli_enabled, true)
    assert.equal(slotHasBoundProxy(getVm(root, 'vm-01')), true)
    assert.equal(getVm(root, 'vm-02').proxy_cli_enabled, false)
    assert.equal(slotHasBoundProxy(getVm(root, 'vm-02')), false)
    assert.equal(getVm(root, 'vm-03').proxy_cli_enabled, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
