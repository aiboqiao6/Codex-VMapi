import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertCliHopAllowed,
  KERNEL_NATIVE_SLOT_COUNT,
  normalizeInferenceConfig,
  normalizeKernelDataplane,
  normalizeSessionSlots,
  parseSlotEnginePolicyPatch,
  parseSlotPolicyTargets,
  resolveInferenceEngine,
  resolveKernelDataplane,
  resolveOfficialCcInference,
  resolveSessionSlots,
  validateInferenceRoutingPatch,
} from '../../src/lib/vm/slot-engine.mjs'

import { persistSlotEnginePolicy, persistSlotEnginePolicyMany, summarizeVm } from '../../src/lib/vm/vm-registry.mjs'

test('session slots default to native capacity and clamp persisted values', () => {
  assert.equal(KERNEL_NATIVE_SLOT_COUNT, 20)
  assert.equal(normalizeSessionSlots(undefined), 20)
  assert.equal(normalizeSessionSlots(0), 1)
  assert.equal(normalizeSessionSlots(99), 20)
  assert.equal(resolveSessionSlots({ policy: { sessionSlots: 4 } }, { inference: { session_slots: 8 } }), 4)
  assert.equal(resolveSessionSlots({}, { inference: { session_slots: 8 } }), 8)
  assert.equal(normalizeInferenceConfig({}).session_slots, 20)
})

test('routing patch rejects session slots outside the native range', () => {
  assert.deepEqual(validateInferenceRoutingPatch({ inference: { session_slots: 0 } }), [
    'inference.session_slots 必须是 1–20 的整数',
  ])
  assert.deepEqual(validateInferenceRoutingPatch({ inference: { session_slots: 21 } }), [
    'inference.session_slots 必须是 1–20 的整数',
  ])
  assert.deepEqual(validateInferenceRoutingPatch({ inference: { session_slots: 8 } }), [])
})

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-slot-engine-'))
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  return root
}

function writeVm(root, id, extra = {}) {
  const file = path.join(root, 'vms', `${id}.json`)
  fs.writeFileSync(
    file,
    JSON.stringify({
      id,
      name: id,
      platform: 'openai',
      policy: { maxConcurrency: 2 },
      ...extra,
    }),
  )
  return file
}

test('vm engine overrides routing, empty inherits rust', () => {
  assert.equal(resolveInferenceEngine({}, {}), 'rust')
  assert.equal(resolveInferenceEngine({}, { inference: { engine: 'rust' } }), 'rust')
  assert.equal(resolveInferenceEngine({ inference_engine: 'go' }, { inference: { engine: 'rust' } }), 'rust')
  assert.equal(resolveInferenceEngine({ inference_engine: 'rust' }, { inference: { engine: 'go' } }), 'rust')
})

test('retired dataplanes cannot be enabled', () => {
  assert.equal(resolveKernelDataplane({ platform: 'openai' }, {}), null)
  assert.equal(normalizeKernelDataplane('cli-node'), 'wrap')
  for (const dataplane of ['cc', 'crag', 'cc-node']) {
    assert.equal(parseSlotEnginePolicyPatch({ dataplane }).ok, false)
    assert.ok(validateInferenceRoutingPatch({ inference: { dataplane } }).length)
  }
})

test('persistSlotEnginePolicyMany updates listed ids only', () => {
  const root = makeRoot()
  writeVm(root, 'vm-01')
  writeVm(root, 'vm-02')
  const report = persistSlotEnginePolicyMany(root, ['vm-01'], { inference_engine: 'rust' })
  assert.equal(report.updated, 1)
  assert.equal(report.items[0].inference_engine, 'rust')
  const two = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'vm-02.json'), 'utf8'))
  assert.equal(two.inference_engine, undefined)
  fs.rmSync(root, { recursive: true, force: true })
})
