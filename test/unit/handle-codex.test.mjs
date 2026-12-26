import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  isRetryableCodexTransport,
  runCodexKernelHop,
  handleCodexProtocol,
  pickCodexCandidates,
  codexFailureHold,
  codexFailoverBudget,
} from '../../src/lib/protocol/handle-codex.mjs'
import { persistCodexUsage, getVm } from '../../src/lib/vm/vm-registry.mjs'
import { StickyRouter } from '../../src/lib/pool/sticky-router.mjs'
import {
  openAIRuntimeSignals, openAIWaiterCount, resetOpenAIAccountRuntime, tryAcquireOpenAISlot, wakeOpenAIWaiter,
} from '../../src/lib/pool/openai-account-runtime.mjs'
import { rememberCodexResponse } from '../../src/lib/pool/codex-response-routes.mjs'
import { accountTests, withManualPelican, isManualPelican, claimManualPelican } from '../../src/lib/admin/account-test-control.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'

beforeEach(() => resetOpenAIAccountRuntime())

test('legacy context failures tell the caller to compact without retrying or parking the account', async () => {
  const error = { code: 'codex_turn_failed', message: '官方客户端回合失败（contextWindowExceeded）', status: 502 }
  let attempts = 0
  const events = []
  const result = await runCodexKernelHop({
    hop: async ({ onEvent }) => {
      attempts++
      await onEvent('data: ' + JSON.stringify({ type: 'error', error }))
      return { ok: false, status: 502, body: { error } }
    },
    onEvent: (line) => events.push(JSON.parse(line.slice(6))),
  })
  assert.equal(attempts, 1)
  assert.equal(result.status, 400)
  assert.equal(result.body.error.code, 'context_length_exceeded')
  assert.equal(result.body.error.type, 'invalid_request_error')
  assert.equal(events[0].error.code, 'context_length_exceeded')
  assert.equal(codexFailureHold(result), null)
})

test('502 upstream_transport is retryable before commit', () => {
  assert.equal(
    isRetryableCodexTransport({
      ok: false,
      status: 502,
      body: { error: { code: 'upstream_transport' } },
    }),
    true,
  )
  assert.equal(isRetryableCodexTransport({ ok: false, transportError: true, status: 0, committed: false }), true)
  assert.equal(
    isRetryableCodexTransport({
      ok: false,
      status: 502,
      committed: true,
      body: { error: { code: 'upstream_transport' } },
    }),
    false,
  )
  assert.equal(isRetryableCodexTransport({ ok: true, status: 200 }), false)
  assert.equal(isRetryableCodexTransport({ ok: false, status: 401, body: { error: { code: 'oauth_revoked' } } }), false)
})

test('runCodexKernelHop retries a silent first-hop 502 then succeeds', async () => {
  let n = 0
  const events = []
  const result = await runCodexKernelHop({
    hop: async ({ onEvent }) => {
      n += 1
      if (n === 1) return { ok: false, status: 502, body: { error: { code: 'upstream_transport' } } }
      await onEvent('data: {"type":"response.completed"}\n')
      return { ok: true, status: 200, terminalState: 'verified' }
    },
    onEvent: async (line) => events.push(line),
  })
  assert.equal(n, 2)
  assert.equal(result.ok, true)
  assert.equal(result.transport_retried, true)
  assert.equal(events.length, 1)
})

test('runCodexKernelHop does not retry after SSE has started', async () => {
  let n = 0
  const result = await runCodexKernelHop({
    hop: async ({ onEvent }) => {
      n += 1
      await onEvent('data: {"type":"response.created"}\n')
      return { ok: false, status: 502, body: { error: { code: 'upstream_transport' } } }
    },
  })
  assert.equal(n, 1)
  assert.equal(result.ok, false)
  assert.equal(result.transport_retried, undefined)
})

function writeGptVm(root, id) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(path.join(dir, id), { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      id,
      name: id,
      platform: 'openai',
      family: 'codex',
      schedulable: true,
      status: 'running',
      has_token: true,
    }),
  )
  fs.writeFileSync(
    path.join(dir, id, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [{ id: `${id}-acc`, access_token: 'at', refresh_token: 'rt', chatgpt_account_id: id }],
    }),
  )
}

test('admission uses the latest CLI snapshot and restricts quota overrides to a live manual Pelican ticket', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-native-cap-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const id = 'vm-gpt-cap'
  writeGptVm(root, id)
  fs.writeFileSync(path.join(root, 'vms', id + '.json'), JSON.stringify({
    ...getVm(root, id), codex_backend: 'official_native',
  }))
  const run = path.join(root, 'vms', id, 'run')
  const nativeHome = path.join(root, 'vms', id, 'codex-native-home')
  fs.mkdirSync(run)
  fs.mkdirSync(nativeHome)
  fs.writeFileSync(path.join(nativeHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'test-access' } }))
  const now = Date.now()
  const reset = Math.floor(now / 1000) * 1000 + 60_000
  fs.writeFileSync(path.join(run, 'codex-client-quota.json'), JSON.stringify({
    observed_at: now,
    rate_limits: [{ limit_id: 'codex', primary: { window_minutes: 300, used_percent: 95, resets_at: reset / 1000 } }],
  }))
  const headers = { 'x-kin-vm': id }
  assert.equal(pickCodexCandidates(root, { apiKeyKind: 'master', headers }).error, 'quota_exhausted')
  assert.deepEqual(pickCodexCandidates(root, {
    apiKeyKind: 'master', headers: { ...headers, 'x-kin-pelican': '1' },
  }).ids, [])
  assert.equal(pickCodexCandidates(root, {
    apiKeyKind: 'managed', headers: { ...headers, 'x-kin-pelican': '1' },
  }).error, 'quota_exhausted')
  const req = { apiKeyKind: 'master', headers: { ...headers, 'x-kin-pelican': '1' } }
  await withManualPelican(id, async ticket => {
    req.headers['x-kin-manual-test'] = ticket
    const replay = { ...req, headers: { ...req.headers } }
    for (const invalid of [
      { ...req, apiKeyKind: 'managed', headers: { ...req.headers } },
      { ...req, headers: { ...req.headers, 'x-kin-scheduled-message': '1' } },
    ]) {
      claimManualPelican(invalid, id)
      assert.equal(isManualPelican(invalid, id), false)
    }
    claimManualPelican(req, id)
    claimManualPelican(replay, id)
    assert.equal(isManualPelican(replay, id), false)
    assert.equal(isManualPelican(req, 'another'), false)
    assert.deepEqual(pickCodexCandidates(root, req).ids, [id])
  })
  assert.deepEqual(pickCodexCandidates(root, req).ids, [])
  assert.equal(getVm(root, id).resident_protection.reached_5h_reset_at, reset)
})

test('a live 5h usage header above 70% arms protection until one hour after reset', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-header-protection-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const id = 'vm-gpt-protection'
  writeGptVm(root, id)
  const now = 1_900_000_000_000
  persistCodexUsage(root, id, {
    now,
    headers: {
      'x-codex-primary-used-percent': '71',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '60',
    },
  })
  assert.equal(getVm(root, id).resident_protection?.reached_5h_reset_at, now + 60_000)
})

test('retired account metadata cannot select an alternate transport', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-native-only-'))
  try {
    writeGptVm(root, 'vm-gpt-a')
    const file = path.join(root, 'vms/vm-gpt-a.json')
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), bps: { enabled: true } }))
    let nativeCalls = 0
    const logBag = {}
    const result = await handleCodexProtocol({
      req: { headers: { 'x-vm-id': 'vm-gpt-a' }, apiKeyKind: 'user' },
      res: { headersSent: false, write() {}, end() {} },
      protocol: 'openai.responses', ctx: { body: { model: 'gpt-5.4', input: 'hi', stream: false } },
      inbound: { stream: false }, logBag, stats: { errors: 0, requests: 0, by_route: {} },
      json: (_res, status, body) => ({ status, body }), writeSSEHeaders() {},
      routing: {}, projectRoot: root,
      ops: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({ ok: true }),
        ensureBpsRuntime: async () => { throw new Error('Retired transport must never start') },
        streamCodexKernel: async () => { nativeCalls++; return { ok: true, status: 200, body: { id: 'resp-native' } } },
      },
    })
    assert.equal(result.status, 200)
    assert.equal(result.body.id, 'resp-native')
    assert.equal(nativeCalls, 1)
    assert.equal(logBag.via, 'codex-kernel')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('GPT candidates follow the caller owner scope', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-owner-'))
  try {
    writeGptVm(root, 'vm-gpt-platform')
    writeGptVm(root, 'vm-gpt-mine')
    writeGptVm(root, 'vm-gpt-other')
    const setOwner = (id, owner) => {
      const file = path.join(root, 'vms', `${id}.json`)
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), owner_user_id: owner }))
    }
    setOwner('vm-gpt-mine', 'u1')
    setOwner('vm-gpt-other', 'u2')
    const tenant = pickCodexCandidates(
      root,
      { headers: {}, apiKeyKind: 'managed', apiKeyRecord: { user_id: 'u1' } },
      {
        ownerScope: { type: 'user', userId: 'u1' },
      },
    )
    assert.deepEqual(tenant.ids, ['vm-gpt-mine'])
    const session = pickCodexCandidates(root, { headers: {}, panelUser: 'alice', panelRole: 'user', panelUserId: 'u1' })
    assert.deepEqual(session.ids, ['vm-gpt-mine'])
    const platform = pickCodexCandidates(root, { headers: {}, apiKeyKind: 'master' })
    assert.deepEqual(platform.ids, ['vm-gpt-platform'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('quota 429 hops the next GPT slot and records 5h/7d extra', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-hop-'))
  writeGptVm(root, 'vm-gpt-a')
  writeGptVm(root, 'vm-gpt-b')
  const seen = []
  const res = {
    headersSent: false,
    statusCode: 0,
    body: null,
    ended: false,
    write() {},
    end() {
      this.ended = true
    },
  }
  const logBag = {}
  const out = await handleCodexProtocol({
    req: { headers: {}, apiKeyKind: 'user' },
    res,
    protocol: 'openai.responses',
    ctx: { body: { model: 'gpt-5.4', input: 'hi', stream: false } },
    inbound: { stream: false },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ exec }) => {
        seen.push(exec.vmId)
        if (exec.vmId === 'vm-gpt-a') {
          return {
            ok: false,
            status: 429,
            committed: false,
            headers: {
              'x-codex-primary-used-percent': '100',
              'x-codex-primary-window-minutes': '300',
              'x-codex-primary-reset-after-seconds': '60',
            },
            body: { error: { type: 'api_error', code: 'usage_limit_reached', message: '5h' } },
          }
        }
        return {
          ok: true,
          status: 200,
          terminalState: 'verified',
          headers: {
            'x-codex-primary-used-percent': '8',
            'x-codex-primary-window-minutes': '300',
            'x-codex-secondary-used-percent': '3',
            'x-codex-secondary-window-minutes': '10080',
          },
          body: { id: 'resp_ok' },
        }
      },
    },
  })
  assert.deepEqual(seen, ['vm-gpt-a', 'vm-gpt-b'])
  assert.equal(res.statusCode, 200)
  assert.equal(out.id, 'resp_ok')
  assert.equal(logBag.codex_failed_over, true)
  assert.equal(logBag.vm_id, 'vm-gpt-b')
  const spent = getVm(root, 'vm-gpt-a')
  assert.equal(spent.codex.extra.codex_primary_used_percent, 100)
  assert.ok(spent.codex.extra.codex_limited_until)
  assert.equal(spent.codex.usage.quota.utilization_5h, 1)
  assert.equal(spent.schedulable, true)
  assert.equal(spent.schedule_disabled_reason ?? null, null)
  assert.equal(spent.claude?.temp_unschedulable_reason || spent.temp_unschedulable_reason, 'quota_5h_header')
  assert.equal(spent.status, 'running')
  fs.rmSync(root, { recursive: true, force: true })
})

test('persistCodexUsage writes cluster 5h/7d quota', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-persist-'))
  writeGptVm(root, 'vm-gpt-a')
  const now = Date.parse('2026-09-17T00:00:00.000Z')
  persistCodexUsage(root, 'vm-gpt-a', {
    now,
    headers: {
      'x-codex-primary-used-percent': '25',
      'x-codex-primary-window-minutes': '300',
      'x-codex-secondary-used-percent': '10',
      'x-codex-secondary-window-minutes': '10080',
    },
  })
  const vm = getVm(root, 'vm-gpt-a')
  assert.equal(vm.codex.usage.quota.utilization_5h, 0.25)
  assert.equal(vm.codex.usage.quota.utilization_7d, 0.1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('persistCodexUsage keeps switch on and clears restriction after the 5h window opens', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-restore-'))
  writeGptVm(root, 'vm-gpt-a')
  const now = Date.parse('2026-09-17T00:00:00.000Z')
  persistCodexUsage(root, 'vm-gpt-a', {
    now,
    headers: {
      'x-codex-primary-used-percent': '100',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '60',
    },
  })
  const spent = getVm(root, 'vm-gpt-a')
  assert.equal(spent.schedulable, true)
  assert.equal(spent.claude?.temp_unschedulable_reason || spent.temp_unschedulable_reason, 'quota_5h_header')
  persistCodexUsage(root, 'vm-gpt-a', {
    now: now + 61_000,
    headers: {
      'x-codex-primary-used-percent': '12',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '300',
    },
  })
  const restored = getVm(root, 'vm-gpt-a')
  assert.equal(restored.schedulable, true)
  assert.equal(restored.schedule_disabled_reason ?? null, null)
  assert.equal(restored.claude?.temp_unschedulable_reason, undefined)
  fs.rmSync(root, { recursive: true, force: true })
})

test('openai.chat GPT request is washed to Responses before the kernel hop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-wash-'))
  writeGptVm(root, 'vm-gpt-a')
  let hopBody = null
  const writes = []
  const res = {
    headersSent: false,
    write(chunk) {
      this.headersSent = true
      writes.push(String(chunk))
    },
    end() {},
  }
  const logBag = {}
  await handleCodexProtocol({
    req: { headers: { 'user-agent': 'cursor' } },
    res,
    protocol: 'openai.chat',
    ctx: {
      path: '/v1/chat/completions',
      body: {
        model: 'gpt-5.6-sol',
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: 'hello' },
        ],
        stream: true,
        max_completion_tokens: 32,
      },
    },
    inbound: { stream: true },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ body, envelope, onEvent }) => {
        hopBody = envelope?.body || body
        await onEvent('data: {"type":"response.output_text.delta","delta":"Hi"}')
        await onEvent('data: {"type":"response.completed"}')
        return { ok: true, status: 200, terminalState: 'verified' }
      },
    },
  })
  assert.ok(hopBody)
  assert.equal(Array.isArray(hopBody.input), true)
  assert.equal(hopBody.messages, undefined)
  assert.equal(hopBody.input[0].role, 'developer')
  assert.equal(logBag.protocol, 'openai.responses')
  assert.equal(logBag.path, '/v1/responses')
  assert.equal(logBag.hop_meta.inbound_path, '/v1/chat/completions')
  assert.equal(logBag.hop_meta.inbound_protocol, 'openai.chat')
  assert.match(writes.join(''), /chat\.completion\.chunk/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('Astra media is validated before admission and normalized once for the kernel', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-astra-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeGptVm(root, 'vm-gpt-a')
  const calls = []
  const send = async part => {
    const body = { model: 'gpt-6.3-astra', reasoning_effort: 'persistent',
      messages: [{ role: 'user', content: [part] }], stream: true }
    const res = { write() { this.headersSent = true }, end() {} }
    await handleCodexProtocol({
      req: { headers: {} }, res, protocol: 'openai.chat', ctx: { body, path: '/v1/chat/completions' },
      inbound: body, logBag: {}, stats: { errors: 0, requests: 0, by_route: {} },
      json: (_, status) => { res.statusCode = status }, writeSSEHeaders() { res.headersSent = true },
      routing: {}, projectRoot: root, ops: {
        writeCodexKernelConfig() {}, ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ envelope, onEvent }) => {
          calls.push(envelope.body)
          await onEvent('data: {"type":"response.completed"}')
          return { ok: true, status: 200, terminalState: 'verified' }
        },
      },
    })
    return res.statusCode
  }
  assert.equal(await send({ type: 'video_url', video_url: 'file:///tmp/x' }), 400)
  assert.equal(calls.length, 0)
  await send({ type: 'input_audio', input_audio: { data: 'QUJD', format: 'mp3' } })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].reasoning.effort, 'persistent')
  assert.deepEqual(calls[0].input[0].content, [{ type: 'input_audio', audio_url: 'data:audio/mpeg;base64,QUJD' }])
})

test('GPT on anthropic.messages converts and pins a GPT slot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-anth-'))
  writeGptVm(root, 'vm-gpt-a')
  const writes = []
  const res = {
    headersSent: false,
    write(chunk) {
      this.headersSent = true
      writes.push(String(chunk))
    },
    end() {
      this.ended = true
    },
  }
  const logBag = {}
  await handleCodexProtocol({
    req: { headers: { 'user-agent': 'curl/8.0' } },
    res,
    protocol: 'anthropic.messages',
    ctx: {
      body: {
        model: 'gpt-6-astra',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'hello' }],
        stream: true,
      },
    },
    inbound: { stream: true },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {
      codex: {
        protocols: { 'anthropic.messages': { mode: 'convert', enabled: true } },
        convert: { anthropic_to_codex: true },
        clients: { unknown: 'allow', openai_compatible: 'allow' },
      },
    },
    projectRoot: root,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ onEvent }) => {
        await onEvent('data: {"type":"response.output_text.delta","delta":"Hi"}')
        await onEvent('data: {"type":"response.completed"}')
        return { ok: true, status: 200, terminalState: 'verified' }
      },
    },
  })
  assert.equal(logBag.vm_id, 'vm-gpt-a')
  assert.equal(logBag.error_code, undefined)
  assert.match(writes.join(''), /message_start/)
  assert.match(writes.join(''), /Hi/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('nested Responses cached_tokens reaches the request log cache column', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-cache-'))
  writeGptVm(root, 'vm-gpt-a')
  const res = {
    headersSent: false,
    write() {
      this.headersSent = true
    },
    end() {
      this.ended = true
    },
  }
  const logBag = {}
  await handleCodexProtocol({
    req: { headers: {} },
    res,
    protocol: 'openai.responses',
    ctx: { body: { model: 'gpt-5.4', input: [], stream: true } },
    inbound: { stream: true },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ onEvent }) => {
        await onEvent('data: {"type":"response.completed"}')
        return {
          ok: true,
          status: 200,
          terminalState: 'verified',
          // merged trailer + SSE usage: totals flat, cache read nested
          usage: { input_tokens: 120, output_tokens: 9, input_tokens_details: { cached_tokens: 8 } },
        }
      },
    },
  })
  assert.equal(logBag.input_tokens, 112)
  assert.equal(logBag.output_tokens, 9)
  assert.equal(logBag.cache_read_tokens, 8)
  fs.rmSync(root, { recursive: true, force: true })
})

test('request log first_token_ms uses firstTokenAt minus injected ingress t0', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-ttft-'))
  writeGptVm(root, 'vm-gpt-a')
  const res = {
    headersSent: false,
    write() {
      this.headersSent = true
    },
    end() {
      this.ended = true
    },
  }
  const t0 = 1_700_000_000_000
  const logBag = {}
  await handleCodexProtocol({
    req: { headers: {} },
    res,
    protocol: 'openai.responses',
    ctx: { body: { model: 'gpt-5.4', input: [], stream: true } },
    inbound: { stream: true },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    requestStartedAt: t0,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async () => ({
        ok: true,
        status: 200,
        terminalState: 'verified',
        ttftMs: 300,
        firstTokenAt: t0 + 1500,
        usage: { input_tokens: 4, output_tokens: 1 },
      }),
    },
  })
  assert.equal(logBag.first_token_ms, 1500)
  fs.rmSync(root, { recursive: true, force: true })
})

test('request log first_token_ms falls back to hop ttftMs without firstTokenAt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-ttft-fb-'))
  writeGptVm(root, 'vm-gpt-a')
  const res = {
    headersSent: false,
    write() {
      this.headersSent = true
    },
    end() {
      this.ended = true
    },
  }
  const logBag = {}
  await handleCodexProtocol({
    req: { headers: {} },
    res,
    protocol: 'openai.responses',
    ctx: { body: { model: 'gpt-5.4', input: [], stream: true } },
    inbound: { stream: true },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    requestStartedAt: 1_700_000_000_000,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async () => ({
        ok: true,
        status: 200,
        terminalState: 'verified',
        ttftMs: 300,
        usage: { input_tokens: 4, output_tokens: 1 },
      }),
    },
  })
  assert.equal(logBag.first_token_ms, 300)
  fs.rmSync(root, { recursive: true, force: true })
})

test('incomplete Responses stream still bills tokens from the completed event', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-bill-'))
  writeGptVm(root, 'vm-gpt-a')
  const res = {
    headersSent: false,
    write() {
      this.headersSent = true
    },
    end() {
      this.ended = true
    },
  }
  const logBag = {}
  const stats = { errors: 0, requests: 0, by_route: {} }
  await handleCodexProtocol({
    req: { headers: {} },
    res,
    protocol: 'openai.responses',
    ctx: { body: { model: 'gpt-5.5', input: [], stream: true } },
    inbound: { stream: true },
    logBag,
    stats,
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ onEvent }) => {
        await onEvent('data: {"type":"response.output_text.delta","delta":"Hi"}')
        await onEvent(
          'data: {"type":"response.completed","response":{"service_tier":"priority","usage":{"input_tokens":40,"output_tokens":2,"input_tokens_details":{"cached_tokens":5}}}}',
        )
        return {
          ok: false,
          status: 200,
          terminalState: 'incomplete',
          usage: { input_tokens: 0, output_tokens: 0 },
        }
      },
    },
  })
  assert.equal(logBag.input_tokens, 35)
  assert.equal(logBag.output_tokens, 2)
  assert.equal(logBag.cache_read_tokens, 5)
  assert.equal(logBag.usage.service_tier, 'priority')
  assert.equal(logBag.error_code, undefined)
  assert.equal(logBag.final_state, 'verified')
  assert.equal(stats.errors, 0)
  fs.rmSync(root, { recursive: true, force: true })
})

test('panel allowed_models on the VM record rejects other GPT models before the hop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-allow-'))
  writeGptVm(root, 'vm-gpt-a')
  const file = path.join(root, 'vms', 'vm-gpt-a.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...raw, policy: { allowed_models: ['gpt-5.5'] } }))
  let hops = 0
  const run = (model) => {
    const res = { headersSent: false, write() {}, end() {} }
    return handleCodexProtocol({
      req: { headers: { 'user-agent': 'curl/8.0' } },
      res,
      protocol: 'openai.responses',
      ctx: { path: '/v1/responses', body: { model, input: 'hi', stream: false } },
      inbound: { stream: false },
      logBag: {},
      stats: { errors: 0, requests: 0, by_route: {} },
      json: (_res, status, body) => ({ status, body }),
      writeSSEHeaders() {},
      routing: {},
      projectRoot: root,
      ops: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ onEvent }) => {
          hops++
          await onEvent('data: {"type":"response.completed"}')
          return { ok: true, status: 200, terminalState: 'verified' }
        },
      },
    })
  }
  const denied = await run('gpt-5.4')
  assert.equal(denied.status, 400)
  assert.equal(denied.body.error.code, 'model_not_allowed')
  assert.equal(hops, 0)
  await run('gpt-5.5')
  assert.equal(hops, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('GPT slot at max concurrency queues until a seat frees instead of 503', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-queue-'))
  writeGptVm(root, 'vm-gpt-a')
  const file = path.join(root, 'vms', 'vm-gpt-a.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...raw, policy: { maxConcurrency: 1 } }))
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let hops = 0
  const run = (wait) =>
    handleCodexProtocol({
      req: { headers: { 'user-agent': 'curl/8.0' } },
      res: { headersSent: false, write() {}, end() {} },
      protocol: 'openai.responses',
      ctx: { path: '/v1/responses', body: { model: 'gpt-5.5', input: 'hi', stream: false } },
      inbound: { stream: false },
      logBag: {},
      stats: { errors: 0, requests: 0, by_route: {} },
      json: (_res, status, body) => ({ status, body }),
      writeSSEHeaders() {},
      routing: { pool: { fallback_wait_timeout_ms: 5000 } },
      projectRoot: root,
      ops: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ onEvent }) => {
          hops++
          if (wait) await gate
          await onEvent('data: {"type":"response.completed"}')
          return { ok: true, status: 200, terminalState: 'verified' }
        },
      },
    })
  const busy = run(true)
  await new Promise((resolve) => setImmediate(resolve))
  const queued = run(false)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(hops, 1)
  assert.equal(rt.openAIWaiterCount(), 1)
  release()
  const [a, b] = await Promise.all([busy, queued])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(hops, 2)
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

function codexArgs(root, ops, extras = {}) {
  return {
    req: { headers: { 'user-agent': 'curl/8.0', ...(extras.headers || {}) }, apiKeyKind: 'user' },
    res: { headersSent: false, write() {}, end() {} },
    protocol: 'openai.responses',
    ctx: { path: '/v1/responses', body: extras.body || { model: 'gpt-5.5', input: 'hi', stream: false } },
    inbound: { stream: false },
    logBag: extras.logBag || {},
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => ({ status, body }),
    writeSSEHeaders() {},
    routing: extras.routing || { pool: { fallback_wait_timeout_ms: 5000 } },
    projectRoot: root,
    stickyRouter: extras.stickyRouter || null,
    ops: { writeCodexKernelConfig() {}, ...ops },
  }
}

test('priority probes leave streaming and non-streaming requests connected', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-priority-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const vmId = 'vm-gpt-a'
  writeGptVm(root, vmId)
  const file = path.join(root, 'vms', vmId + '.json')
  fs.writeFileSync(file, JSON.stringify({ ...getVm(root, vmId), policy: { maxConcurrency: 1 } }))
  for (const stream of [false, true]) {
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const business = codexArgs(root, {
      ensureCodexKernel: async () => ({ ok: true }),
      async streamCodexKernel({ signal, onEvent }) {
        if (stream) await onEvent('data: {"type":"response.created"}')
        started.resolve(signal)
        await finish.promise
        return { ok: true, status: 200, body: { id: 'resp-test' } }
      },
    })
    business.inbound.stream = stream
    business.ctx.body.stream = stream
    business.writeSSEHeaders = () => { business.res.headersSent = true }
    business.res.end = () => {}
    const inFlight = handleCodexProtocol(business)
    const active = await started.promise
    const priority = codexArgs(root, { ensureCodexKernel: async () => assert.fail('no lease') },
      { headers: { 'x-kin-vm': vmId, 'x-kin-pelican': '1' } })
    priority.req.apiKeyKind = 'master'
    priority.testPriority = 2
    try {
      assert.equal((await handleCodexProtocol(priority)).status, 429)
      assert.equal(active.aborted, false)
      assert.equal(openAIRuntimeSignals(vmId).inFlight, 1)
    } finally {
      finish.resolve()
      await inFlight
    }
    assert.equal(openAIRuntimeSignals(vmId).inFlight, 0)
    assert.equal(openAIWaiterCount(), 0)
  }
})

test('priority account tests return immediately if all occupied leases are protected', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-protected-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const vmId = 'vm-gpt-a'
  writeGptVm(root, vmId)
  const file = path.join(root, 'vms', vmId + '.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), policy: { maxConcurrency: 1 } }))
  const occupied = tryAcquireOpenAISlot(vmId, { test: true, testPriority: 2, onPreempt: () => assert.fail('equal priority') })
  t.after(() => occupied.release())
  const request = codexArgs(root, {
    ensureCodexKernel: async () => assert.fail('no lease'),
  }, { headers: { 'x-kin-vm': vmId, 'x-kin-pelican': '1' } })
  request.req.apiKeyKind = 'master'
  request.testPriority = 2
  const result = await handleCodexProtocol(request)
  assert.equal(result.status, 429)
  assert.equal(result.body.error.code, 'pool_overloaded')
  assert.equal(result.body.error.details.reason, 'capacity_unavailable')
  assert.equal(openAIWaiterCount(), 0)
})

test('the authenticated batch loopback bypasses the standalone queue', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-batch-loopback-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeGptVm(root, 'vm-gpt-a')
  const blocker = Promise.withResolvers()
  const standalone = accountTests.run('vm-other', () => blocker.promise)
  try {
    const { handleProtocol } = createHandleProtocol({
      cfg: { paths: { project: root } },
      routingConfig: {},
      requireAuth(req) { req.apiKeyKind = 'master'; return true },
      readBody: async () => ({ model: 'gpt-5.4', input: 'test', stream: false }),
      requestLog: { start: () => ({ request_id: 'batch-loopback', t0: Date.now() }) },
      stats: { errors: 0, requests: 0, by_route: {} },
      json: (_res, status, body) => ({ status, body }),
      codexOps: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async () => ({ ok: true, status: 200, body: { id: 'resp-batch' } }),
      },
    })
    const req = new EventEmitter()
    req.headers = { 'x-kin-vm': 'vm-gpt-a', 'x-kin-test-batch': '1', 'x-kin-pelican': '1' }
    const response = handleProtocol(req, new EventEmitter(), 'openai.responses', '/v1/responses')
    assert.equal(accountTests.snapshot('vm-gpt-a').queued, 0)
    assert.equal((await response).body.id, 'resp-batch')
    assert.equal(accountTests.snapshot('vm-other').running, true)
  } finally {
    blocker.resolve()
    await standalone
  }
})

test('#A07: two admissions racing through kernel init never exceed a cap of 1', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-atomic-'))
  writeGptVm(root, 'vm-gpt-a')
  const file = path.join(root, 'vms', 'vm-gpt-a.json')
  fs.writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), policy: { maxConcurrency: 1 } }),
  )
  let active = 0
  let maxActive = 0
  const ops = {
    ensureCodexKernel: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { ok: true }
    },
    streamCodexKernel: async ({ onEvent }) => {
      active += 1
      maxActive = Math.max(maxActive, active, rt.openAIRuntimeSignals('vm-gpt-a').inFlight)
      await new Promise((resolve) => setTimeout(resolve, 10))
      await onEvent('data: {"type":"response.completed"}')
      active -= 1
      return { ok: true, status: 200, terminalState: 'verified' }
    },
  }
  const [a, b] = await Promise.all([
    handleCodexProtocol(codexArgs(root, ops)),
    handleCodexProtocol(codexArgs(root, ops)),
  ])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(maxActive, 1)
  assert.equal(rt.openAIRuntimeSignals('vm-gpt-a').inFlight, 0)
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('#A04: the fifth GPT slot is reached after four slots fail over', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-fifth-'))
  const ids = ['vm-gpt-a', 'vm-gpt-b', 'vm-gpt-c', 'vm-gpt-d', 'vm-gpt-e']
  for (const id of ids) writeGptVm(root, id)
  const seen = []
  const logBag = {}
  const out = await handleCodexProtocol(
    codexArgs(
      root,
      {
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ exec, onEvent }) => {
          seen.push(exec.vm.id)
          if (seen.length < 5) {
            return { ok: false, status: 429, body: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } }
          }
          await onEvent('data: {"type":"response.completed"}')
          return { ok: true, status: 200, terminalState: 'verified' }
        },
      },
      { logBag, routing: { failover: { max_account_switches: 10 } } },
    ),
  )
  assert.equal(out.status, 200)
  assert.equal(seen.length, 5)
  assert.equal(new Set(seen).size, 5)
  assert.equal(logBag.attempt_count, 5)
  assert.equal(logBag.vm_id, seen[4])
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('uncommitted 503 server_error fails over to the next GPT slot', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-503-'))
  for (const id of ['vm-gpt-a', 'vm-gpt-b']) writeGptVm(root, id)
  const seen = []
  const logBag = {}
  const out = await handleCodexProtocol(
    codexArgs(
      root,
      {
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ exec, onEvent }) => {
          seen.push(exec.vm.id)
          if (seen.length === 1) {
            return {
              ok: false,
              status: 503,
              committed: false,
              body: { error: { type: 'server_error', code: 'server_error', message: 'busy' } },
            }
          }
          await onEvent('data: {"type":"response.completed"}')
          return { ok: true, status: 200, terminalState: 'verified' }
        },
      },
      { logBag, routing: { failover: { max_same_account_retries: 0 } } },
    ),
  )
  assert.equal(out.status, 200)
  assert.equal(seen.length, 2)
  assert.notEqual(seen[0], seen[1])
  assert.equal(logBag.attempt_count, 2)
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('overload immediately removes the account from business scheduling without retrying it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-overload-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const id of ['vm-gpt-a', 'vm-gpt-b']) writeGptVm(root, id)
  const seen = []
  const out = await handleCodexProtocol(
    codexArgs(root, {
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ exec, onEvent }) => {
        seen.push(exec.vm.id)
        if (exec.vm.id === 'vm-gpt-a')
          return {
            ok: false,
            status: 503,
            body: {
              error: { code: 'server_error', message: 'Our servers are currently overloaded. Please try again later.' },
            },
          }
        assert.equal(getVm(root, 'vm-gpt-a').account_health.status, 'testing')
        await onEvent('data: {"type":"response.completed"}')
        return { ok: true, status: 200, terminalState: 'verified' }
      },
    }),
  )
  assert.equal(out.status, 200)
  assert.deepEqual(seen, ['vm-gpt-a', 'vm-gpt-b'])
  assert.equal(getVm(root, 'vm-gpt-a').schedulable, true)
})

for (const pinned of [false, true]) {
  test(
    'official HTTP 200 SSE serverOverloaded immediately quarantines ' +
      (pinned ? 'a pinned test' : 'a business request'),
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-native-overload-'))
      t.after(() => fs.rmSync(root, { recursive: true, force: true }))
      writeGptVm(root, 'vm-gpt-a')
      const failure = { code: 'codex_turn_failed', message: '官方客户端回合失败（serverOverloaded）' }
      let calls = 0
      const args = codexArgs(
        root,
        {
          ensureCodexKernel: async () => ({ ok: true }),
          streamCodexKernel: async ({ onEvent }) => {
            calls++
            await onEvent(
              'data: ' + JSON.stringify({ type: 'response.created', response: { id: 'fake-overloaded' } }) + '\n\n',
            )
            await onEvent('data: ' + JSON.stringify({ type: 'error', error: failure }) + '\n\n')
            return { ok: false, status: 200, body: { error: failure }, committed: true }
          },
        },
        { headers: pinned ? { 'x-kin-vm': 'vm-gpt-a' } : {} },
      )
      args.req.apiKeyKind = 'master'
      await handleCodexProtocol(args)
      assert.equal(calls, 1)
      const saved = getVm(root, 'vm-gpt-a')
      assert.equal(saved.account_health.status, pinned ? 'review_required' : 'testing')
      if (pinned) assert.ok(Date.parse(saved.account_health.next_test_at) > Date.now())
      assert.equal(pickCodexCandidates(root, { headers: {}, apiKeyKind: 'master' }).ids.includes('vm-gpt-a'), false)
      assert.equal(saved.schedulable, true)
    },
  )
}

test('uncommitted 500 server_error fails over to the next GPT slot', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-500-'))
  for (const id of ['vm-gpt-a', 'vm-gpt-b']) writeGptVm(root, id)
  const seen = []
  const out = await handleCodexProtocol(
    codexArgs(
      root,
      {
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ exec, onEvent }) => {
          seen.push(exec.vm.id)
          if (seen.length === 1) {
            return {
              ok: false,
              status: 500,
              committed: false,
              body: { error: { type: 'server_error', code: 'server_error', message: 'upstream' } },
            }
          }
          await onEvent('data: {"type":"response.completed"}')
          return { ok: true, status: 200, terminalState: 'verified' }
        },
      },
      { routing: { failover: { max_same_account_retries: 0 } } },
    ),
  )
  assert.equal(out.status, 200)
  assert.deepEqual(seen, ['vm-gpt-a', 'vm-gpt-b'])
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('transient GPT failures retry the same account three times before switching', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-same-retry-'))
  for (const id of ['vm-gpt-a', 'vm-gpt-b']) writeGptVm(root, id)
  const seen = []
  const logBag = {}
  const out = await handleCodexProtocol(
    codexArgs(
      root,
      {
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ exec, onEvent }) => {
          seen.push(exec.vm.id)
          if (exec.vm.id === 'vm-gpt-a') {
            return {
              ok: false,
              status: 500,
              committed: false,
              body: { error: { type: 'server_error', code: 'server_error', message: 'upstream' } },
            }
          }
          await onEvent('data: {"type":"response.completed"}')
          return { ok: true, status: 200, terminalState: 'verified' }
        },
      },
      {
        logBag,
        routing: { failover: { max_total_attempts: 12, max_same_account_retries: 3, max_account_switches: 3 } },
      },
    ),
  )
  assert.equal(out.status, 200)
  assert.deepEqual(seen, ['vm-gpt-a', 'vm-gpt-a', 'vm-gpt-a', 'vm-gpt-a', 'vm-gpt-b'])
  assert.equal(logBag.attempt_count, 5)
  assert.equal(logBag.codex_same_account_retried, 3)
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('same-account retry never replays after the first SSE event', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-same-emitted-'))
  for (const id of ['vm-gpt-a', 'vm-gpt-b']) writeGptVm(root, id)
  const seen = []
  const out = await handleCodexProtocol(
    codexArgs(root, {
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ exec, onEvent }) => {
        seen.push(exec.vm.id)
        await onEvent('data: {"type":"response.created"}')
        return { ok: false, status: 500, committed: false, body: { error: { code: 'server_error' } } }
      },
    }),
  )
  assert.equal(out, undefined)
  assert.deepEqual(seen, ['vm-gpt-a'])
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('Codex tries every distinct eligible account once despite legacy switch and attempt caps', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  assert.deepEqual(codexFailoverBudget({ failover: { max_total_attempts: 3, max_account_switches: 2 } }), {
    maxSameAccountRetries: 3,
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-budget-'))
  for (let i=0; i<15; i++) writeGptVm(root, 'vm-gpt-' + i)
  const seen = []
  const out = await handleCodexProtocol(
    codexArgs(
      root,
      {
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ exec }) => {
          seen.push(exec.vm.id)
          return { ok: false, status: 500, committed: false, body: { error: { code: 'server_error' } } }
        },
      },
      { routing: { failover: { max_total_attempts: 2, max_account_switches: 0, max_same_account_retries: 0 } } },
    ),
  )
  assert.equal(out.status, 500)
  assert.equal(seen.length, 15)
  assert.equal(new Set(seen).size, 15)
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('a 401 parks the GPT slot so the next request skips it', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-401-'))
  for (const id of ['vm-gpt-a', 'vm-gpt-b']) writeGptVm(root, id)
  const seen = []
  const ops = {
    ensureCodexKernel: async () => ({ ok: true }),
    streamCodexKernel: async ({ exec, onEvent }) => {
      seen.push(exec.vm.id)
      if (exec.vm.id === 'vm-gpt-a') {
        return {
          ok: false,
          status: 401,
          committed: false,
          body: { error: { type: 'authentication_error', code: 'oauth_401', message: 'token expired' } },
        }
      }
      await onEvent('data: {"type":"response.completed"}')
      return { ok: true, status: 200, terminalState: 'verified' }
    },
  }
  const first = await handleCodexProtocol(codexArgs(root, ops))
  assert.equal(first.status, 200)
  assert.deepEqual(seen, ['vm-gpt-a', 'vm-gpt-b'])
  assert.ok(rt.openAIAccountHold('vm-gpt-a'))
  seen.length = 0
  const second = await handleCodexProtocol(codexArgs(root, ops))
  assert.equal(second.status, 200)
  assert.deepEqual(seen, ['vm-gpt-b'])
  rt.resetOpenAIAccountRuntime()
  fs.rmSync(root, { recursive: true, force: true })
})

test('local native session capacity does not start an upstream rate-limit hold', () => {
  assert.equal(codexFailureHold({ status: 429, body: { error: { code: 'native_busy' } } }), null)
  assert.equal(codexFailureHold({ status: 429, body: { error: { code: 'rate_limit_exceeded' } } }).reason, 'rate_limited')
})

test('failure holds ignore committed streams and request-shaped 400s', () => {
  const now = 1_700_000_000_000
  assert.equal(codexFailureHold({ ok: false, status: 401, committed: true }, now), null)
  assert.equal(
    codexFailureHold({ ok: false, status: 400, body: { error: { code: 'invalid_request_error' } } }, now),
    null,
  )
  assert.deepEqual(codexFailureHold({ ok: false, status: 401, committed: false }, now), {
    until: now + 5 * 60_000,
    reason: 'oauth_401',
  })
  assert.equal(
    codexFailureHold(
      { ok: false, status: 401, body: { error: { code: 'invalid_request', message: 'token expired' } } },
      now,
    ).reason,
    'oauth_401',
  )
  assert.equal(
    codexFailureHold(
      { ok: false, status: 403, body: { error: { code: 'content_policy_violation', message: 'blocked' } } },
      now,
    ),
    null,
  )
})

test('busy pool waits beyond the former timeout and resumes without 429', async t => {
  const { args, id } = waitFixture(t)
  const held = tryAcquireOpenAISlot(id, { concurrency: 1 })
  t.after(() => held.release())
  const pending = handleCodexProtocol(args)
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(openAIWaiterCount(), 1)
  held.release()
  assert.equal((await pending).status, 200)
  assert.equal(openAIWaiterCount(), 0)
})

function waitFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-wait-'))
  const id = 'vm-gpt-wait'
  writeGptVm(root, id)
  const file = path.join(root, 'vms', id + '.json')
  const change = patch => fs.writeFileSync(file, JSON.stringify({ ...getVm(root,id), ...patch }))
  change({ policy: { maxConcurrency: 1 } })
  const args = codexArgs(root, {
    ensureCodexKernel: async () => ({ ok: true }),
    streamCodexKernel: async () => ({ ok: true, status: 200, body:{ id:'resp-ok' } }),
  }, {routing:{pool:{fallback_wait_timeout_ms:1000}}})
  args.res = Object.assign(new EventEmitter(), args.res, { setHeader() {} })
  t.after(() => { args.res.emit('close'); resetOpenAIAccountRuntime(); fs.rmSync(root,{recursive:true,force:true}) })
  return {root, id, args, change}
}

for (const cause of ['quota','rest','maintenance','cooldown','upstream-429']) {
  test('empty pool resumes after capacity notification: ' + cause, async t => {
    const {root,id,args,change} = waitFixture(t)
    const now = Date.now()
    if (cause === 'quota') change({codex:{extra:{codex_5h_used_percent:99,codex_5h_reset_at:new Date(now+3600000).toISOString()}}})
    if (cause === 'maintenance') change({maintenance:true})
    if (cause === 'cooldown') change({resident_protection:{login_at:now}})
    if (cause === 'rest') {
      const clock = delta => new Date(now+delta*3600000).toISOString().slice(11,16)
      change({policy:{active_hours:{start:clock(2),end:clock(4),timezone:'UTC'}}})
    }
    let attempts=0
    args.ops.streamCodexKernel=async()=> {
      if (++attempts === 1 && cause==='upstream-429')
        return {ok:false,status:429,body:{error:{code:'rate_limit_exceeded'}}}
      return {ok:true,status:200,body:{id:'ok'}}
    }
    const pending=handleCodexProtocol(args)
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(openAIWaiterCount(),1)
    assert.equal(openAIRuntimeSignals(id).inFlight,0)
    assert.equal(args.stats.errors,0)
    writeGptVm(root,'vm-new')
    wakeOpenAIWaiter()
    assert.equal((await pending).status,200)
    assert.equal(args.logBag.vm_id,'vm-new')
    assert.equal(openAIWaiterCount(),0)
  })
}

test('closing a waiting connection removes the waiter without dispatching or sending an error',async t=>{
  const {args,change}=waitFixture(t)
  change({maintenance:true})
  const pending=handleCodexProtocol(args)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(openAIWaiterCount(),1)
  args.res.emit('close')
  assert.equal(await pending,undefined)
  assert.equal(openAIWaiterCount(),0)
  assert.equal(args.logBag.final_state,'cancelled')
  assert.equal(args.stats.errors,0)
})

function emptyCodexRes() {
  return { headersSent: false, write() {}, end() {} }
}

async function hopCodex({ root, stickyRouter, routing = {}, headers = {}, body, onHop, queryOpenaiQuota, logBag = {} }) {
  const envelopes = []
  const res = emptyCodexRes()
  const out = await handleCodexProtocol({
    req: { headers, apiKeyKind: 'user' },
    res,
    protocol: 'openai.responses',
    ctx: { body },
    inbound: { stream: false },
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, payload) => {
      res.statusCode = status
      res.body = payload
      return payload
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing,
    projectRoot: root,
    stickyRouter,
    ops: {
      queryOpenaiQuota,
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async (args) => {
        envelopes.push(args.envelope)
        if (onHop) return onHop(args)
        return { ok: true, status: 200, terminalState: 'verified', body: { id: 'resp_ok' } }
      },
    },
  })
  return { out, envelopes, res }
}

test('response delta without a session header routes to its original account and session instead of a new sticky fingerprint', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-response-route-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  try {
    writeGptVm(root, 'vm-a')
    writeGptVm(root, 'vm-b')
    rememberCodexResponse(root, { apiKeyKind: 'user' }, 'resp-origin', { vmId: 'vm-b', sessionId: 'original-session' })
    const result = await hopCodex({
      root,
      stickyRouter: sticky,
      body: { model: 'gpt-5.4', previous_response_id: 'resp-origin', input: 'a different delta prompt', stream: false },
    })
    assert.equal(result.envelopes.length, 1)
    assert.equal(result.envelopes[0].session.session_id, 'original-session')
    assert.equal(result.envelopes[0].session.previous_response_id, 'resp-origin')
    const picked = pickCodexCandidates(
      root,
      { headers: {}, apiKeyKind: 'user' },
      { stickyRouter: sticky, body: { model: 'gpt-5.4', previous_response_id: 'resp-origin', input: 'changed again' } },
    )
    assert.deepEqual(picked.ids, ['vm-b'])
  } finally {
    sticky.db?.close?.()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a completed response stores an account route for a later delta with a different prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-response-bind-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  try {
    writeGptVm(root, 'vm-a')
    await hopCodex({
      root,
      stickyRouter: sticky,
      body: { model: 'gpt-5.4', input: 'first prompt', stream: false },
      onHop: async ({ onEvent }) => {
        await onEvent('data: {"type":"response.completed","response":{"id":"resp-recorded","output":[]}}\n\n')
        return { ok: true, status: 200, terminalState: 'verified', body: { id: 'resp-recorded' } }
      },
    })
    writeGptVm(root, 'vm-b')
    const picked = pickCodexCandidates(
      root,
      { headers: {}, apiKeyKind: 'user' },
      { stickyRouter: sticky, body: { model: 'gpt-5.4', previous_response_id: 'resp-recorded', input: 'new delta' } },
    )
    assert.deepEqual(picked.ids, ['vm-a'])
  } finally {
    sticky.db?.close?.()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('codex rebuild outbound session is not the inbound session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-sess-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  writeGptVm(root, 'vm-gpt-a')
  const inbound = '11111111-1111-4111-8111-111111111111'
  const { envelopes } = await hopCodex({
    root,
    stickyRouter: sticky,
    headers: { 'x-session-id': inbound },
    body: {
      model: 'gpt-5.4',
      input: 'hi',
      stream: false,
      prompt_cache_key: inbound,
      conversation_id: inbound,
      session_id: inbound,
      previous_response_id: 'resp_keep',
    },
  })
  const session = envelopes[0].session
  assert.notEqual(session.session_id, inbound)
  assert.match(session.session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(session.previous_response_id, 'resp_keep')
  assert.equal(envelopes[0].body.prompt_cache_key, session.session_id)
  assert.equal(envelopes[0].body.conversation_id, undefined)
  assert.equal(envelopes[0].body.session_id, undefined)
  sticky.db?.close?.()
  fs.rmSync(root, { recursive: true, force: true })
})

test('codex kernel envelope preserves official routing headers without client auth', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-routing-headers-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  writeGptVm(root, 'vm-gpt-a')
  const { envelopes } = await hopCodex({
    root,
    stickyRouter: sticky,
    headers: {
      authorization: 'Bearer sub2api-key',
      originator: 'Codex Desktop',
      'openai-beta': 'responses_websockets=2026-02-06',
      'session-id': 'session:t',
      'thread-id': 'thread:t',
      'x-client-request-id': 'request:t',
      'x-codex-beta-features': 'remote_compaction_v2',
      'x-codex-turn-metadata': '{"thread_id":"t"}',
      'x-codex-window-id': 'window:2',
      'x-openai-internal-codex-responses-lite': 'true',
    },
    body: { model: 'gpt-6.1-sol', input: 'hi', stream: false, service_tier: 'fast' },
  })
  const session = envelopes[0].session
  assert.deepEqual(envelopes[0].headers, {
    originator: 'Codex Desktop',
    'openai-beta': 'responses_websockets=2026-02-06',
    'session-id': session.session_id,
    'thread-id': 'thread:t',
    'x-client-request-id': 'request:t',
    'x-codex-beta-features': 'remote_compaction_v2',
    'x-codex-turn-metadata': '{"thread_id":"t"}',
    'x-codex-window-id': 'window:2',
    'x-openai-internal-codex-responses-lite': 'true',
    'x-codex-routing-hint': 'model=gpt-6.1-sol;tier=priority',
  })
  assert.notEqual(envelopes[0].headers['session-id'], 'session:t')
  assert.equal(envelopes[0].headers['session-id'], session.session_id)
  assert.equal(envelopes[0].headers.authorization, undefined)
  assert.equal(envelopes[0].body.service_tier, 'priority')
  sticky.db?.close?.()
  fs.rmSync(root, { recursive: true, force: true })
})

test('codex rebuild outbound session is stable on the same slot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-stable-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  writeGptVm(root, 'vm-gpt-a')
  const inbound = 'sess-stable'
  const first = await hopCodex({
    root,
    stickyRouter: sticky,
    headers: { 'x-session-id': inbound },
    body: { model: 'gpt-5.4', input: 'hi', stream: false },
  })
  const second = await hopCodex({
    root,
    stickyRouter: sticky,
    headers: { 'x-session-id': inbound },
    body: { model: 'gpt-5.4', input: 'hi again', stream: false },
  })
  assert.equal(first.envelopes[0].session.session_id, second.envelopes[0].session.session_id)
  sticky.db?.close?.()
  fs.rmSync(root, { recursive: true, force: true })
})

test('codex rebuild remints session after failover to another slot', async () => {
  const rt = await import('../../src/lib/pool/openai-account-runtime.mjs')
  rt.resetOpenAIAccountRuntime()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-fail-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  writeGptVm(root, 'vm-gpt-a')
  writeGptVm(root, 'vm-gpt-b')
  const inbound = 'sess-fail'
  const seen = []
  const envelopes = []
  const res = emptyCodexRes()
  await handleCodexProtocol({
    req: { headers: { 'x-session-id': inbound }, apiKeyKind: 'user' },
    res,
    protocol: 'openai.responses',
    ctx: { body: { model: 'gpt-5.4', input: 'hi', stream: false } },
    inbound: { stream: false },
    logBag: {},
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, payload) => {
      res.statusCode = status
      return payload
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    stickyRouter: sticky,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ exec, envelope }) => {
        seen.push(exec.vmId)
        envelopes.push(envelope)
        if (exec.vmId === 'vm-gpt-a') {
          return {
            ok: false,
            status: 429,
            committed: false,
            headers: {
              'x-codex-primary-used-percent': '100',
              'x-codex-primary-window-minutes': '300',
              'x-codex-primary-reset-after-seconds': '60',
            },
            body: { error: { type: 'api_error', code: 'usage_limit_reached', message: '5h' } },
          }
        }
        return { ok: true, status: 200, terminalState: 'verified', body: { id: 'resp_ok' } }
      },
    },
  })
  assert.deepEqual(seen, ['vm-gpt-a', 'vm-gpt-b'])
  assert.equal(envelopes.length, 2)
  assert.notEqual(envelopes[0].session.session_id, inbound)
  assert.notEqual(envelopes[1].session.session_id, inbound)
  assert.notEqual(envelopes[0].session.session_id, envelopes[1].session.session_id)
  rt.resetOpenAIAccountRuntime()
  sticky.db?.close?.()
  fs.rmSync(root, { recursive: true, force: true })
})

test('codex passthrough keeps the inbound session and cache key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-pass-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  writeGptVm(root, 'vm-gpt-a')
  const inbound = 'sess-pass'
  const { envelopes } = await hopCodex({
    root,
    stickyRouter: sticky,
    routing: { sticky: { outbound_session: 'passthrough' } },
    headers: { 'x-session-id': inbound },
    body: {
      model: 'gpt-5.4',
      input: 'hi',
      stream: false,
      prompt_cache_key: 'cache-pass',
      conversation_id: inbound,
    },
  })
  assert.equal(envelopes[0].session.session_id, inbound)
  assert.equal(envelopes[0].body.prompt_cache_key, 'cache-pass')
  assert.equal(envelopes[0].body.conversation_id, inbound)
  sticky.db?.close?.()
  fs.rmSync(root, { recursive: true, force: true })
})

test('codex passthrough without an inbound session derives a stable fallback session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-pass-fallback-'))
  const sticky = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  writeGptVm(root, 'vm-gpt-a')
  const opener = (question) => ({
    model: 'gpt-5.4',
    stream: false,
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '<system-reminder>Today: 2026-10-04; cwd: /work/demo</system-reminder>' },
          { type: 'input_text', text: question },
        ],
      },
    ],
  })
  const routing = { sticky: { outbound_session: 'passthrough' } }
  const first = await hopCodex({ root, stickyRouter: sticky, routing, body: opener('会话 A 的问题') })
  const again = await hopCodex({ root, stickyRouter: sticky, routing, body: opener('会话 A 的问题') })
  const other = await hopCodex({ root, stickyRouter: sticky, routing, body: opener('会话 B 的问题') })
  const sessionId = first.envelopes[0].session.session_id
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(again.envelopes[0].session.session_id, sessionId)
  assert.notEqual(other.envelopes[0].session.session_id, sessionId)
  sticky.db?.close?.()
  fs.rmSync(root, { recursive: true, force: true })
})

test('openai.responses stream names each kernel SSE frame after its payload type', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-sse-names-'))
  writeGptVm(root, 'vm-gpt-a')
  const writes = []
  const res = {
    headersSent: false,
    write(chunk) {
      this.headersSent = true
      writes.push(String(chunk))
    },
    end() {},
  }
  await handleCodexProtocol({
    req: { headers: {} },
    res,
    protocol: 'openai.responses',
    ctx: { path: '/v1/responses', body: { model: 'gpt-5.5', input: 'hi', stream: true } },
    inbound: { stream: true },
    logBag: {},
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, body) => {
      res.statusCode = status
      res.body = body
      return body
    },
    writeSSEHeaders() {
      res.headersSent = true
    },
    routing: {},
    projectRoot: root,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ onEvent }) => {
        // kin-codex-kernel labels every frame "event: response"
        for (const line of [
          'event: response',
          'data: {"type":"response.created","response":{"id":"resp_1"}}',
          '',
          'event: response',
          'data: {"type":"response.output_text.delta","delta":"pong"}',
          '',
          'event: response',
          'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}',
          '',
        ]) {
          await onEvent(line)
        }
        return { ok: true, status: 200, terminalState: 'verified' }
      },
    },
  })
  const out = writes.join('')
  assert.doesNotMatch(out, /^event: response$/m)
  assert.match(out, /^event: response\.created\ndata: \{"type":"response\.created"/m)
  assert.match(out, /^event: response\.output_text\.delta\ndata: /m)
  assert.match(out, /^event: response\.completed\ndata: /m)
  fs.rmSync(root, { recursive: true, force: true })
})

test('tool argument disagreement terminates the client stream instead of recording token usage as success', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-args-'))
  writeGptVm(root, 'vm-gpt-tools')
  let wire = ''
  const res = {
    headersSent: false,
    write: (chunk) => {
      wire += chunk
    },
    end() {},
  }
  const stats = { errors: 0, requests: 0, by_route: {} }
  const logBag = {}
  try {
    await handleCodexProtocol({
      req: { headers: {}, apiKeyKind: 'user' },
      res,
      protocol: 'openai.chat',
      ctx: { body: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'edit' }], stream: true } },
      inbound: { stream: true },
      logBag,
      stats,
      projectRoot: root,
      routing: {},
      json: (_res, status, body) => {
        throw new Error(`Unexpected JSON ${status}: ${JSON.stringify(body)}`)
      },
      writeSSEHeaders: () => {
        res.headersSent = true
      },
      ops: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ onEvent }) => {
          for (const event of [
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { type: 'function_call', call_id: 'call_a', id: 'fc_a', name: 'edit', arguments: '' },
            },
            { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":' },
            { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"other":true}' },
            { type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 3 } } },
          ])
            await onEvent(`data: ${JSON.stringify(event)}`)
          return { ok: true, status: 200, usage: { input_tokens: 20, output_tokens: 3 }, terminalState: 'verified' }
        },
      },
    })
    assert.match(wire, /"code":"tool_arguments_mismatch"/)
    assert.doesNotMatch(wire, /"finish_reason":"tool_calls"/)
    assert.equal(stats.errors, 1)
    assert.equal(logBag.error_code, 'tool_arguments_mismatch')
    assert.equal(logBag.upstream_status, 502)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a scheduled continuation with saved preferences stops once the account recovers', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-scheduled-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeGptVm(root, 'vm-a')
  const filename = path.join(root, 'vms/vm-a.json')
  const source = JSON.parse(fs.readFileSync(filename, 'utf8'))
  const req = { headers: { 'x-kin-vm': 'vm-a', 'x-kin-scheduled-message': '1' }, apiKeyKind: 'master' }
  const body = { model: 'gpt-test', input: 'hello' }

  fs.writeFileSync(filename, JSON.stringify({
    ...source, account_health: { status: 'degraded' }, message_schedule: { enabled: true },
  }))
  assert.deepEqual(pickCodexCandidates(root, req, { body }).ids, ['vm-a'])
  fs.writeFileSync(filename, JSON.stringify({
    ...source, account_health: { status: 'healthy' }, message_schedule: { enabled: true },
  }))
  assert.equal(pickCodexCandidates(root, req, { body }).error, 'no_codex_vm')
  assert.deepEqual(pickCodexCandidates(root, { ...req, headers: { 'x-kin-vm': 'vm-a' } }, { body }).ids, ['vm-a'])
})

test('a busy home that releases soon retains the original CLI thread', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cache-'))
  const stickyRouter = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  t.after(() => { stickyRouter.db?.close?.(); fs.rmSync(root, { recursive: true, force: true }) })
  writeGptVm(root, 'vm-a')
  const req = { root, stickyRouter, headers: { 'x-session-id': 'warm' }, body: { model: 'test', input: 'same' },
    routing: { codex: { quota: { max_concurrency: 1 } } } }
  const first = await hopCodex(req)
  writeGptVm(root, 'vm-b')
  const slot = tryAcquireOpenAISlot('vm-a')
  t.after(() => slot.release())
  setTimeout(() => slot.release(), 60)
  const next = await hopCodex(req)
  assert.equal(next.envelopes[0].session.session_id, first.envelopes[0].session.session_id)
})

test('confirmed migration replaces only the expected home and preserves a newer binding', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-move-'))
  const router = new StickyRouter({ dataDir: root, config: { sticky: { enabled: true } } })
  t.after(() => { router.db?.close?.(); fs.rmSync(root, { recursive: true, force: true }) })
  const binding = id => ({ accountId: id, vmId: id, sessionId: 'thread-' + id })
  router.bind('session', binding('a'))
  const from = router.resolve('session')
  router.bind('session', binding('b'))
  assert.equal(router.resolve('session').vmId, 'a')
  assert.equal(router.bind('session', binding('b'), { migrateFrom: from }), true)
  assert.equal(router.resolve('session').sessionId, 'thread-b')
  assert.equal(router.bind('session', binding('c'), { migrateFrom: from }), false)
  assert.equal(router.resolve('session').vmId, 'b')
})

test('quota crosses the cap during admission: A to B stays on B even if C is idle', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-rotate-'))
  const stickyRouter = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  t.after(() => { stickyRouter.db?.close?.(); fs.rmSync(root, { recursive: true, force: true }) })
  const id = 'vm-a'
  writeGptVm(root, id)
  const base = path.join(root, 'vms', id)
  fs.mkdirSync(path.join(base, 'codex-native-home'))
  fs.writeFileSync(path.join(base, 'codex-native-home/auth.json'), JSON.stringify({ tokens: { access_token: 'test' } }))
  fs.writeFileSync(base + '.json', JSON.stringify({ ...getVm(root, id), codex_backend: 'official_native', native_handoff_required: false }))
  fs.mkdirSync(path.join(base, 'run'))
  const reset = Math.floor(Date.now()/1000) + 3600
  const snapshot = used => fs.writeFileSync(path.join(base, 'run/codex-client-quota.json'), JSON.stringify({
    observed_at: Date.now(), rate_limits: [{ limit_id: 'codex', primary: { window_minutes: 300, used_percent: used, resets_at: reset } }],
  }))
  snapshot(90)
  const req = { root, stickyRouter, headers: { 'x-session-id': 'move' }, body: { model: 'test', input: 'question' },
    logBag: {}, queryOpenaiQuota: async () => { snapshot(95); return { ok:true } } }
  const key = stickyRouter.extractPoolKey({ headers:req.headers }, req.body, { platform:'openai' })
  stickyRouter.bind(key, { accountId:id, vmId:id, sessionId:'original' })
  writeGptVm(root, 'vm-b')
  const moved = await hopCodex(req)
  assert.equal(req.logBag.cache_route?.route, 'move')
  assert.equal(stickyRouter.resolve(key).vmId, 'vm-b')
  writeGptVm(root, 'vm-c')
  const next = await hopCodex(req)
  assert.equal(req.logBag.cache_route.route, 'reuse')
  assert.equal(next.envelopes[0].session.session_id, moved.envelopes[0].session.session_id)
})

test('a temporary borrow never steals the binding, even if the borrowed turn succeeds', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-borrow-'))
  const stickyRouter = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  t.after(() => { stickyRouter.db?.close?.(); fs.rmSync(root, { recursive: true, force: true }) })
  writeGptVm(root, 'vm-a')
  const req = { root, stickyRouter, headers: { 'x-session-id': 'warm' }, logBag: {}, body: { model:'test', input:'test' },
    routing:{ codex:{quota:{max_concurrency:1}}, pool:{sticky_wait_timeout_ms:0} } }
  const first = await hopCodex(req)
  writeGptVm(root, 'vm-b')
  const slot = tryAcquireOpenAISlot('vm-a')
  try {
    const next = await hopCodex(req)
    assert.notEqual(first.envelopes[0].session.session_id, next.envelopes[0].session.session_id)
    assert.equal(req.logBag.cache_route.route,'borrow')
    writeGptVm(root, 'vm-c')
    const again = await hopCodex(req)
    assert.equal(req.logBag.cache_route.warm_backup,true)
    assert.equal(req.logBag.vm_id,'vm-b')
    assert.equal(again.envelopes[0].session.session_id,next.envelopes[0].session.session_id)
  } finally { slot.release() }
  const back = await hopCodex(req)
  assert.equal(first.envelopes[0].session.session_id, back.envelopes[0].session.session_id)
})

test('dispatch sticks to the tool account and its original speed and model until the next independent turn', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-tool-'))
  const stickyRouter=new StickyRouter({dataDir:path.join(root,'data'),config:{sticky:{enabled:true}}})
  t.after(()=>{stickyRouter.db?.close?.();fs.rmSync(root,{recursive:true,force:true})})
  const slots=['vm-a','vm-b']
  const set=(id,dispatch)=>{
    const base=path.join(root,'vms',id)
    if(!fs.existsSync(base)){
      writeGptVm(root,id)
      fs.mkdirSync(path.join(base,'codex-native-home'))
      fs.writeFileSync(path.join(base,'codex-native-home/auth.json'),JSON.stringify({tokens:{access_token:'test'}}))
      fs.mkdirSync(path.join(base,'run'))
    }
    fs.writeFileSync(base+'.json',JSON.stringify({...getVm(root,id),codex_backend:'official_native',native_handoff_required:false,codex_dispatch:dispatch}))
    fs.writeFileSync(path.join(base,'run/codex-client-quota.json'),JSON.stringify({observed_at:Date.now(),rate_limits:[
      {limit_id:'codex',primary:{window_minutes:300,used_percent:10,resets_at:Math.floor(Date.now()/1000)+3600}}]}))
  }
  set(slots[0],{model:'gpt-5.4',fast:true,rush:false}) // ignored legacy model
  const logBag={}
  const req={root,stickyRouter,logBag,headers:{'x-session-id':'one'},body:{model:'gpt-5.5',input:'hello'}}
  const run=async (input,output=[])=> {
    const {envelopes}=await hopCodex({...req,body:{...req.body,input},onHop:async ({exec,onEvent})=>{
      const body={id:'resp-'+Math.random(),status:'completed',output}
      await onEvent('data: '+JSON.stringify({type:'response.completed',response:body}))
      return {ok:true,status:200,body}
    }})
    return [logBag.vm_id,envelopes[0]?.body.model,envelopes[0]?.body.service_tier,logBag.upstream_model]
  }
  assert.deepEqual(await run('hello',[{type:'function_call',name:'echo',call_id:'id1',arguments:'{}'}]),['vm-a','gpt-5.5','priority','gpt-5.5'])
  set(slots[0],{fast:false,rush:false})
  set(slots[1],{fast:false,rush:true})
  assert.deepEqual(await run([{type:'function_call_output',call_id:'id1',output:'done'}]),['vm-a','gpt-5.5','priority','gpt-5.5'])
  assert.deepEqual(await run('next'),['vm-b','gpt-5.5',undefined,'gpt-5.5'])
  assert.equal(logBag.cache_route.route,'move')
  assert.equal(logBag.cache_route.reason,'rush')
  assert.deepEqual(await run('again'),['vm-b','gpt-5.5',undefined,'gpt-5.5'])
  assert.equal(logBag.cache_route.route,'reuse')
})

for (const quotaAtPick of [91, 92, 94, 95]) {
  test(`complete tool history migrates once at ${quotaAtPick}% when the original slot reaches its cap`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tool-quota-'))
    const stickyRouter = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
    t.after(() => { stickyRouter.db.close(); fs.rmSync(root, { recursive: true, force: true }) })
    const original = 'vm-a'
    writeGptVm(root, original)
    const base = path.join(root, 'vms', original)
    fs.mkdirSync(path.join(base, 'codex-native-home'))
    fs.writeFileSync(path.join(base, 'codex-native-home/auth.json'), JSON.stringify({ tokens: { access_token: 'test' } }))
    fs.writeFileSync(base + '.json', JSON.stringify({ ...getVm(root, original), codex_backend: 'official_native',
      native_handoff_required: false, codex_dispatch: { fast: true } }))
    fs.mkdirSync(path.join(base, 'run'))
    const resets_at = Math.floor(Date.now()/1000) + 3600
    const snapshot = used_percent => fs.writeFileSync(path.join(base, 'run/codex-client-quota.json'), JSON.stringify({
      observed_at: Date.now(), rate_limits: [{ limit_id: 'codex', primary: { window_minutes: 300, used_percent, resets_at } }],
    }))
    snapshot(20)
    const call = { type:'function_call', name:'echo', arguments:'{}', call_id:'call-a' }
    const output = { type:'function_call_output', call_id:call.call_id, output:'done' }
    const user = { type:'message', role:'user', content:'echo' }
    const req = { root, stickyRouter, headers:{'x-session-id':'quota-tool'}, logBag:{},
      routing:{codex:{quota:{limit_5h:quotaAtPick <= 92 ? 0.92 : 0.95}}},
      body:{ model:'gpt-5.4', input:[user], tools:[{ type:'function', name:'echo', parameters:{type:'object'} }] } }
    const started = await hopCodex({...req, onHop: async () => ({ok:true,status:200,body:{id:'resp-one',output:[call]}})})
    const key = stickyRouter.extractPoolKey({headers:req.headers},req.body,{platform:'openai'})
    assert.equal(stickyRouter.resolve(key).vmId,original)
    writeGptVm(root, 'vm-b')
    snapshot(quotaAtPick)
    const input = [user,call,output]
    if (quotaAtPick === 91 || quotaAtPick === 95) input.push({ type:'message', role:'developer', content:'new context' })
    const continued = await hopCodex({
      ...req,
      body: { ...req.body, input, ...(quotaAtPick >= 94 ? {previous_response_id:'resp-one'} : {}) },
      queryOpenaiQuota: async () => { snapshot(quotaAtPick <= 92 ? 92 : 95); return {ok:true} },
    })
    assert.equal(continued.res.statusCode,200,JSON.stringify(continued.res.body?.error))
    assert.equal(continued.envelopes.length,1)
    const sent = continued.envelopes[0]
    assert.deepEqual(sent.body.input,input)
    assert.equal(sent.body.previous_response_id,undefined)
    assert.equal(sent.session.previous_response_id,null)
    assert.equal(sent.body.service_tier,'priority')
    assert.notEqual(sent.session.session_id, started.envelopes[0].session.session_id)
    assert.equal(req.logBag.vm_id,'vm-b')
    assert.equal(req.logBag.cache_route.route,'move')
    assert.equal(stickyRouter.resolve(key).vmId,'vm-b')
    const delta = codexArgs(root, { ensureCodexKernel: () => assert.fail('delta must not move') },
      { ...req, body:{...req.body,input:[output],previous_response_id:'resp-one'} })
    const controller = new AbortController()
    const waiting = handleCodexProtocol({...delta, testSignal: controller.signal})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(openAIWaiterCount(),1)
    controller.abort()
    assert.equal(await waiting,undefined)
    const next = await hopCodex({...req,body:{...req.body,input:[...input,user]}})
    assert.equal(next.envelopes[0].session.session_id,sent.session.session_id)
  })
}

test('a caller-supplied tool history survives an uncommitted 429 without rerunning its tool', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'codex-replay-429-'))
  const stickyRouter = new StickyRouter({ dataDir:path.join(root,'data'), config:{sticky:{enabled:true}} })
  t.after(()=>{ stickyRouter.db.close(); fs.rmSync(root,{recursive:true,force:true}) })
  writeGptVm(root,'vm-a')
  const user = {role:'user',content:'go'}
  const call = {type:'function_call',name:'echo',arguments:'{}',call_id:'c'}
  const output = {type:'function_call_output',call_id:'c',output:'ok'}
  const req = {root,stickyRouter,headers:{'x-session-id':'demo'},body:{model:'gpt-5.4',input:[user]},logBag:{}}
  await hopCodex({...req,onHop:async()=>({ok:true,status:200,body:{id:'resp-test',output:[call]}})})
  writeGptVm(root,'vm-b')
  const seen = []
  const result = await hopCodex({...req,body:{...req.body,input:[user,call,output]},onHop:async ({exec})=>{
    seen.push(exec.vm.id)
    return seen.length===1 ? {ok:false,status:429,committed:false,body:{error:{code:'rate_limit_exceeded'}}}
      : {ok:true,status:200,body:{id:'resp-ok',output:[]}}
  }})
  assert.equal(result.res.statusCode,200)
  assert.deepEqual(seen,['vm-a','vm-b'])
  assert.equal(req.logBag.cache_route.rebuilt_tool_history,true)
  assert.deepEqual(result.envelopes[1].body.input,[user,call,output])
  assert.equal(req.logBag.cache_route.route,'move')
})

const responsesPing = 'event: ping\ndata: {"type":"ping"}\n\n'

test('Responses keeps idle kernel startup and tool waits alive only between SSE records', async t => {
  const { args } = waitFixture(t)
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  const writes = []
  args.inbound.stream = args.ctx.body.stream = true
  args.res.write = data => writes.push(data)
  args.writeSSEHeaders = res => { res.headersSent = true }
  args.ops.ensureCodexKernel = async () => {
    t.mock.timers.tick(15000)
    assert.deepEqual(writes, [responsesPing])
    return { ok: true }
  }
  args.ops.streamCodexKernel = async ({ onEvent }) => {
    t.mock.timers.tick(4000)
    await onEvent('event: response.created')
    await onEvent('data: {"type":"response.created"}')
    t.mock.timers.tick(15000)
    assert.equal(writes.length, 2)
    await onEvent('')
    t.mock.timers.tick(15000)
    assert.equal(writes.length, 4)
    args.res.writableNeedDrain = true
    t.mock.timers.tick(15000)
    assert.equal(writes.length, 4)
    args.res.writableNeedDrain = false
    t.mock.timers.tick(15000)
    t.mock.timers.tick(15000)
    assert.deepEqual(writes.slice(4), [responsesPing, responsesPing])
    await onEvent('data: {"type":"response.completed"}')
    await onEvent('')
    return { ok: true, status: 200 }
  }
  await handleCodexProtocol(args)
  t.mock.timers.tick(30000)
  assert.equal(writes.length, 8)
  assert.equal(args.logBag.attempt_count, 1)
})

test('Responses stops idle pings immediately on disconnect during kernel startup', async t => {
  const { args } = waitFixture(t)
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  args.inbound.stream = args.ctx.body.stream = true
  const writes = []
  args.res.write = data => writes.push(data)
  args.writeSSEHeaders = res => { res.headersSent = true }
  args.ops.ensureCodexKernel = async () => {
    t.mock.timers.tick(15000)
    args.res.emit('close')
    t.mock.timers.tick(15000)
    return { ok: true }
  }
  args.ops.streamCodexKernel = async () => assert.fail('cancelled request dispatched')
  await handleCodexProtocol(args)
  assert.deepEqual(writes, [responsesPing])
  assert.equal(args.logBag.final_state, 'cancelled')
})

for (const websocket of [false, true]) {
  test(`idle ${websocket ? 'WebSocket' : 'SSE'} stays alive while admission is suspended and stops on close`, async t => {
    const { args, change } = waitFixture(t)
    change({ maintenance: true })
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const writes = []
    args.inbound.stream = args.ctx.body.stream = true
    args.res.write = data => writes.push(data)
    args.writeSSEHeaders = res => { res.headersSent = true }
    if (websocket) args.req.queuePing = () => writes.push('ws-ping')
    const pending = handleCodexProtocol(args)
    await new Promise(resolve => setImmediate(resolve))
    for (let i = 0; i < 3; ++i) {
      t.mock.timers.tick(15000)
      await new Promise(resolve => setImmediate(resolve))
    }
    args.res.emit('close')
    await pending
    t.mock.timers.tick(30000)
    assert.deepEqual(writes, Array(3).fill(websocket ? 'ws-ping' : responsesPing))
    assert.equal(args.res.headersSent, !websocket)
    assert.equal(args.logBag.attempt_count, 0)
    assert.equal(openAIWaiterCount(), 0)
  })
}

test('a queue heartbeat is not model output and does not block later 429 failover',async t=>{
  const {root,args,change}=waitFixture(t)
  change({maintenance:true})
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const writes=[]
  args.inbound.stream=true
  args.ctx.body.stream=true
  args.res.write=line=>writes.push(line)
  args.writeSSEHeaders=res=>{res.headersSent=true}
  let attempts=0
  args.ops.streamCodexKernel=async ({onEvent})=>{
    if (++attempts===1) return {ok:false,status:429,body:{error:{code:'rate_limit_exceeded'}}}
    await onEvent('data: {"type":"response.completed","response":{"id":"ok","output":[]}}\n\n')
    return {ok:true,status:200}
  }
  const pending=handleCodexProtocol(args)
  await new Promise(resolve=>setImmediate(resolve))
  now+=20000
  change({maintenance:false})
  writeGptVm(root,'vm-b')
  wakeOpenAIWaiter()
  await pending
  assert.equal(writes[0], responsesPing)
  assert.ok(writes.join('').includes('response.completed'))
  assert.equal(attempts,2)
  assert.equal(args.stats.errors,0)
})

test('rechecking access after waiting prevents a revoked request from using a freed account',async t=>{
  const {args,change}=waitFixture(t)
  change({maintenance:true})
  args.refreshAdmission=()=>null
  const waiting=handleCodexProtocol(args)
  await new Promise(resolve=>setImmediate(resolve))
  change({maintenance:false})
  wakeOpenAIWaiter()
  const result=await waiting
  assert.equal(result.status,403)
  assert.equal(args.logBag.attempt_count,0)
  assert.equal(openAIWaiterCount(),0)
})

test('quota waits recheck automatically and resume after a reset without an external wake', async t=>{
  const {args,change}=waitFixture(t)
  const now=Date.now()
  change({codex:{extra:{codex_5h_used_percent:95,codex_5h_reset_at:new Date(now+5000).toISOString()}}})
  t.mock.timers.enable({apis:['Date','setTimeout'],now})
  const pending=handleCodexProtocol(args)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(openAIWaiterCount(),1)
  t.mock.timers.tick(15001)
  const result=await pending
  assert.equal(result.status,200)
  assert.equal(openAIWaiterCount(),0)
  assert.ok(args.logBag.cache_route.wait_ms>=15000)
})

test('Astra keeps summary jobs and successive context windows off the pending tool thread', async () => {
  const session = { session_id: 'stable', input_format: 'openai.responses', caller_scope: 'key:1' }
  const input = [{ type: 'additional_tools', tools: [{ type: 'function', name: 'echo' }] },
    { type: 'message', role: 'user', content: 'task' }, { type: 'message', role: 'developer', content: 'context' }]
  const body = { model: 'gpt-6.3-astra', input, tool_choice: 'auto' }
  const meta = (window_number, request_kind = 'turn') => JSON.stringify({
    request_kind, window_number, context_window_id: '01a2a429-b1f9-7651-8f43-51c19c3d5ed' + window_number,
  })
  const run = async (raw, overrides = {}, base = session) => {
    const original = { ...body, ...overrides }
    const headers = { 'x-codex-turn-metadata': raw }
    const envelope = { session: base, headers, body: original }
    let sent
    await runCodexKernelHop({ args: { body: original, envelope }, hop: async args => {
      sent = args.envelope
      assert.equal(args.body, sent.body)
      return { ok: true, status: 200 }
    } })
    assert.equal(original.tool_choice, 'auto')
    assert.equal(base.session_id, 'stable')
    assert.equal(sent.session.caller_scope, base.caller_scope)
    assert.equal(sent.body.input, original.input)
    return sent
  }
  const old = await run(meta(5))
  const compact = await run(meta(5, 'compaction'))
  const next = await run(meta(6))
  assert.equal(new Set([old, compact, next].map(x => x.session.session_id)).size, 3)
  assert.equal(compact.body.tool_choice, 'none')
  assert.equal(next.body.tool_choice, 'auto')
  assert.equal((await run(meta(6))).session.session_id, next.session.session_id)
  assert.equal((await run(meta(6), { input: [...input, { type: 'custom_tool_call_output', call_id: 'a', output: 'ok' }] })).session.session_id, next.session.session_id)
  for (const raw of [undefined, '{', '{}', 'null', 'x'.repeat(17000), meta(0), meta(-1), meta(5, 'unknown')])
    assert.equal((await run(raw)).session.session_id, 'stable')
  for (const overrides of [{ previous_response_id: 'resp_old' }, { model: 'other' }, { input: [{ type: 'function_call_output' }] }])
    assert.equal((await run(meta(5, 'compaction'), overrides)).session.session_id, 'stable')
})

for (const mode of ['rebuild', 'passthrough']) {
  test('Ultra child requests keep independent sticky threads under the parent session in ' + mode, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-ultra-'))
    const stickyRouter = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
    t.after(() => { stickyRouter.db?.close?.(); fs.rmSync(root, { recursive: true, force: true }) })
    writeGptVm(root, 'vm-a')
    const model = 'gpt-6.3-astra'
    const id = n => '01a2b0e5-dbd2-7d30-a622-455b6728d59' + n
    const send = async (n, metadataOnly = false) => {
      const headers = { 'session-id': id(0), 'thread-id': id(n),
        'x-codex-turn-metadata': JSON.stringify({ model, reasoning_effort: 'ultra' }),
        ...(n ? { 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': id(0) } : {}) }
      const body = { model, input: 'task', reasoning: { effort: 'xhigh' }, stream: false }
      if (metadataOnly) {
        body.client_metadata = { thread_id: id(n), session_id: id(0), 'x-openai-subagent': 'collab_spawn',
          'x-codex-turn-metadata': headers['x-codex-turn-metadata'] }
        delete headers['x-openai-subagent']
        headers['thread-id'] = id(0)
      }
      const { envelopes } = await hopCodex({ root, stickyRouter, headers, body, routing: { sticky: { outbound_session: mode } } })
      return envelopes[0]
    }
    const out = []
    for (const i of [0, 1, 2, 1, 0]) out.push(await send(i))
    out.push(await send(2, true))
    const threads = out.map(e => e.session.session_id)
    assert.equal(new Set(threads).size, 3)
    assert.equal(threads[0], threads[4])
    assert.equal(threads[1], threads[3])
    assert.equal(threads[2], threads[5])
    assert.ok(out.every(e => e.body.reasoning.effort === 'ultra'))
  })
}
