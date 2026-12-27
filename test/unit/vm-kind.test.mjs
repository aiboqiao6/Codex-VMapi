import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isCodexVm, normalizeVmKind, stampVmKind } from '../../src/lib/vm/vm-kind.mjs'
import { summarizeVm } from '../../src/lib/vm/vm-registry.mjs'
import { buildRecreatedVmRecord } from '../../src/lib/vm/vm-recreate.mjs'

test('null or non-object VM is unsupported, not a TypeError', () => {
  assert.equal(normalizeVmKind(null).kind, null)
  assert.equal(normalizeVmKind(undefined).kind, null)
  assert.equal(isCodexVm(null), false)
  assert.equal(isCodexVm(undefined), false)
})

test('unmarked VM is unsupported', () => {
  const kind = normalizeVmKind({ id: 'vm-01', inference_engine: 'rust' })
  assert.equal(kind.kind, null)
  assert.equal(kind.platform, null)
  assert.equal(isCodexVm({ inference_engine: 'rust' }), false)
})

test('explicit openai/codex wins over missing flags', () => {
  const kind = normalizeVmKind({ platform: 'openai', family: 'codex' })
  assert.equal(kind.kind, 'codex')
  assert.equal(isCodexVm({ platform: 'openai' }), true)
})

test('explicit anthropic ignores leftover Codex flags', () => {
  const vm = { platform: 'anthropic', family: 'claude', codex_kernel: true, inference_engine: 'codex' }
  assert.equal(isCodexVm(vm), false)
  assert.equal(normalizeVmKind(vm).kind, null)
})

test('legacy unmarked Codex flags still classify as Codex', () => {
  assert.equal(isCodexVm({ codex_kernel: true }), true)
  assert.equal(isCodexVm({ inference_engine: 'codex' }), true)
  assert.equal(isCodexVm({ runtime: { codex_kernel: '1' } }), true)
})

test('stamp writes platform and drops the other credential bag', () => {
  const claude = { claude: { email: 'a@x' }, codex: { email: 'b@x' } }
  assert.throws(() => stampVmKind(claude, { platform: 'anthropic' }), {code:'unsupported_platform'})

  const codex = { claude: { email: 'a@x' } }
  stampVmKind(codex, { family: 'codex' })
  assert.equal(codex.platform, 'openai')
  assert.equal(codex.codex_kernel, true)
  assert.equal(codex.claude, undefined)
  assert.deepEqual(codex.codex, {})
})

test('summarizeVm does not mix Claude email onto a Codex slot', () => {
  const summary = summarizeVm({
    id: 'vm-codex-01',
    platform: 'openai',
    family: 'codex',
    claude: { email: 'claude@x', has_access: true },
  })
  assert.equal(summary.platform, 'openai')
  assert.equal(summary.family, 'codex')
  assert.equal(summary.email, null)
  assert.equal(summary.has_token, false)
})

test('recreate keeps Codex kind and wipes Claude leftover', () => {
  const next = buildRecreatedVmRecord({
    id: 'vm-09',
    name: '09',
    platform: 'openai',
    family: 'codex',
    claude: { email: 'old@x', has_access: true },
  })
  assert.equal(next.platform, 'openai')
  assert.equal(next.family, 'codex')
  assert.equal(next.claude, undefined)
  assert.deepEqual(next.codex, {})
})
