import test from 'node:test'
import assert from 'node:assert/strict'
import { pickCodexSlots, isCodexSlotReady } from '../../src/lib/pool/codex-slot-pool.mjs'
import { normalizeOpenAIQuotaPolicy } from '../../src/lib/pool/openai-quota-policy.mjs'
import { recommendedConcurrency, markResidentAccountLogin } from '../../src/lib/pool/resident-account-policy.mjs'
const now = Date.now()
const vm = { id:'vm-safe', family:'codex', has_token:true, status:'running' }
const pinned = account => pickCodexSlots([account], { pin:vm.id, now, pelican:true }).ids
test('the default applies to pinned evaluations too', () => {
  assert.equal(normalizeOpenAIQuotaPolicy().limit_5h, 0.92)
  assert.deepEqual(pinned({...vm, utilization_5h:0.92}), [])
})
test('maintenance blocks both normal and diagnostic admissions', () => {
  const record = {...vm, maintenance:true}
  assert.equal(isCodexSlotReady(record), false)
  assert.deepEqual(pinned(record), [])
})
test('login cannot be bypassed by a test or clearing cooldown', () => {
  const record = {...vm}
  markResidentAccountLogin(record, now-4*3600000)
  record.resident_protection.cleared_at = now
  assert.deepEqual(pinned(record), [])
})
test('two unequal accounts do not lose the entire larger capacity', () => {
  assert.ok(recommendedConcurrency([4,0.2]) >= 3)
})
