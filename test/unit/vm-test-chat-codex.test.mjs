import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  listTestableModels,
  resolveTestModels,
  runVmTestChat,
  syncCodexCatalog,
  testChatCredentialMode,
} from '../../src/lib/admin/vm-test-chat.mjs'

test('account tests retain complete HTML beyond the former 4000-character preview', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-full-test-output-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)
  const drawing = '<html><svg>' + '<circle r="10"/>'.repeat(400) + '</svg></html>'
  const { baseUrl } = await startLoopbackServer(t, () => ({
    status: 200,
    body: { id: 'resp_full', status: 'completed', output_text: drawing },
  }))
  const result = await runVmTestChat({
    projectRoot: root,
    vmId: 'vm-codex-01',
    model: 'gpt-5.4',
    prompt: 'complete output',
    baseUrl,
    apiKey: 'test-master-key',
    assess_quality: false,
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, drawing)
})

function seedCodexVm(root, id = 'vm-codex-01') {
  const vms = path.join(root, 'vms')
  fs.mkdirSync(path.join(vms, id), { recursive: true })
  fs.writeFileSync(
    path.join(vms, `${id}.json`),
    JSON.stringify({
      id,
      name: id,
      status: 'running',
      schedulable: true,
      platform: 'openai',
      codex_backend: 'official_native',
      family: 'codex',
      proxy_cli_enabled: true,
      proxy: { id: `proxy-${id}`, url: 'socks5h://127.0.0.1:1080', host: '127.0.0.1', port: 1080 },
      codex: { has_access: true },
    }),
  )
  fs.mkdirSync(path.join(vms, id, 'codex-native-home'), { recursive: true })
  fs.writeFileSync(
    path.join(vms, id, 'codex-native-home/auth.json'),
    JSON.stringify({
      tokens: { access_token: 'codex-access', refresh_token: 'codex-refresh', id_token: 'fake-id' },
    }),
  )
  fs.writeFileSync(
    path.join(vms, id, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [{ access_token: 'codex-access', refresh_token: 'codex-refresh' }],
    }),
  )
}

function seedRouting(root) {
  const configDir = path.join(root, 'src', 'config')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'routing.json'), JSON.stringify({}))
}

test('a retired BPS flag does not change the Codex diagnostic or its login guard', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-bps-test-error-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)
  const file = path.join(root, 'vms/vm-codex-01.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), bps: { enabled: true } }))
  const { baseUrl } = await startLoopbackServer(t, () => ({
    status: 401,
    body: { error: { code: 'invalid_grant', message: 'fixture Codex login expired' } },
  }))
  const result = await runVmTestChat({
    projectRoot: root,
    vmId: 'vm-codex-01',
    model: 'gpt-5.4',
    prompt: 'fixture',
    baseUrl,
    apiKey: 'fake',
  })
  assert.equal(result.ok, false)
  assert.equal(result.via, 'v1-loopback')
  assert.equal(result.error.code, 'oauth_unauthorized')
  assert.equal(JSON.parse(fs.readFileSync(file)).account_health.status, 'login_required')
})

test('manual and batch diagnostic failures still quarantine serverOverloaded with quality assessment disabled', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-test-overload-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)
  const { baseUrl } = await startLoopbackServer(t, () => ({
    status: 503,
    body: { error: { code: 'server_overloaded', message: '官方客户端回合失败（serverOverloaded）' } },
  }))
  const result = await runVmTestChat({
    projectRoot: root,
    vmId: 'vm-codex-01',
    model: 'gpt-5.4',
    prompt: 'test',
    baseUrl,
    apiKey: 'fake',
    assess_quality: false,
  })
  assert.equal(result.ok, false)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms/vm-codex-01.json'), 'utf8'))
  assert.equal(saved.account_health?.status, 'review_required')
  assert.equal(saved.account_health?.trigger, 'test_failure')
  assert.ok(Date.parse(saved.account_health.next_test_at) > Date.now())
  assert.equal(saved.schedulable, true)
})

test('test interruptions and unavailable seats preserve account state and session isolation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-test-preempted-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)
  const replies = [
    { status: 409, body: { error: { code: 'account_test_preempted', message: 'interrupted' } } },
    { status: 429, body: { error: { code: 'pool_overloaded', message: 'pool busy' } } },
    { status: 200, body: { id: 'resp-scheduled', output_text: 'ok' } },
  ]
  const { baseUrl, calls } = await startLoopbackServer(t, () => replies.shift())
  const options = {
    projectRoot: root,
    vmId: 'vm-codex-01',
    model: 'gpt-5.4',
    prompt: 'fixture',
    baseUrl,
    apiKey: 'fake',
    assess_quality: false,
    failure_policy: 'cooldown',
  }
  assert.equal((await runVmTestChat(options)).error.code, 'account_test_preempted')
  assert.equal((await runVmTestChat(options)).error.code, 'pool_overloaded')
  assert.equal((await runVmTestChat({ ...options, session_id: 'resident-session' })).ok, true)
  assert.notEqual(calls[0].headers['session-id'], calls[1].headers['session-id'])
  assert.equal(calls[2].headers['session-id'], 'resident-session')
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms/vm-codex-01.json'), 'utf8'))
  assert.equal(saved.manual_cooldown, undefined)
  assert.equal(saved.account_health, undefined)
})

async function startLoopbackServer(t, respond) {
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    calls.push({
      url: `http://${req.headers.host}${req.url}`,
      headers: req.headers,
      body,
    })
    const reply = await respond()
    res.writeHead(reply.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply.body))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, calls }
}

for (const mode of ['default', 'legacy explicit', 'health probe']) {
  test(`slow loopback respects ${mode} deadline policy`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-testchat-slow-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    seedCodexVm(root)
    seedRouting(root)

    // Compress the old 90s/180s deadline so this regression stays fast.
    const realSetTimeout = globalThis.setTimeout
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
      realSetTimeout(callback, delay >= 10000 ? 5 : delay, ...args),
    )
    const { baseUrl } = await startLoopbackServer(t, async () => {
      await new Promise((resolve) => realSetTimeout(resolve, 30))
      return {
        status: 200,
        body: {
          id: 'resp_slow',
          object: 'response',
          model: 'gpt-5.4',
          output_text: 'completed after the former test deadline',
          status: 'completed',
        },
      }
    })
    const result = await runVmTestChat({
      projectRoot: root,
      vmId: 'vm-codex-01',
      model: 'gpt-5.4',
      prompt: 'hello',
      baseUrl,
      apiKey: 'test-master-key',
      ...(mode === 'default' ? {} : { timeoutMs: 180000 }),
      ...(mode === 'health probe' ? { extraHeaders: { 'x-kin-health-real': '1' } } : {}),
    })
    if (mode === 'health probe') {
      assert.equal(result.ok, false)
      assert.equal(result.error?.code, 'aborted')
      return
    }
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(result.text, 'completed after the former test deadline')
  })
}

test('listTestableModels(openai) hides Claude ids', () => {
  const gpt = listTestableModels('openai')
  const claude = listTestableModels('anthropic')
  assert.ok(gpt.length > 0)
  assert.ok(claude.length > 0)
  assert.ok(gpt.every((m) => /^(gpt-|codex-)/i.test(m.id) || m.family === 'codex'))
  assert.ok(claude.every((m) => !/^(gpt-|codex-)/i.test(m.id) && m.family !== 'codex'))
  assert.ok(gpt.some((m) => m.id === 'gpt-5.4'))
  assert.ok(!gpt[0].id.includes('mini'))
})

test('testChatCredentialMode reports Codex slots as codex', () => {
  assert.equal(testChatCredentialMode({ platform: 'openai', family: 'codex' }), 'codex')
})

test('runVmTestChat Codex slot loopbacks /v1/responses and never /v1/messages', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-testchat-codex-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)

  const { baseUrl, calls } = await startLoopbackServer(t, () => ({
    status: 200,
    body: {
      id: 'resp_test',
      object: 'response',
      model: 'gpt-5.4',
      output_text: 'hello from responses',
      usage: { input_tokens: 8, output_tokens: 3 },
      status: 'completed',
      kin: { vm_id: 'vm-codex-01' },
    },
  }))

  const result = await runVmTestChat({
    projectRoot: root,
    vmId: 'vm-codex-01',
    model: 'gpt-5.4',
    prompt: 'hello',
    max_tokens: 64,
    baseUrl,
    apiKey: 'test-master-key',
  })

  assert.equal(result.ok, true)
  assert.equal(result.text, 'hello from responses')
  assert.equal(result.debug?.path, '/v1/responses')
  assert.equal(result.debug?.inbound_class, 'openai_responses')
  assert.equal(result.credential_mode, 'codex')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers['x-kin-vm'], 'vm-codex-01')
  assert.equal(calls[0].headers.authorization, 'Bearer test-master-key')
  assert.match(String(calls[0].headers['user-agent'] || ''), /codex_cli_rs/i)
  assert.ok(calls[0].headers['x-codex-installation-id'])
  assert.equal(calls[0].body.model, 'gpt-5.4')
  assert.equal(Array.isArray(calls[0].body.input), true)
  assert.equal(calls[0].body.input[0].role, 'user')
  assert.equal(calls[0].body.input[0].content[0].type, 'input_text')
  assert.equal(calls[0].body.input[0].content[0].text, 'hello')
  assert.equal(calls[0].body.stream, true)
  assert.equal(calls[0].body.store, false)
  assert.equal(calls[0].body.max_output_tokens, undefined)
  assert.equal(calls[0].body.reasoning?.effort, 'medium')
  assert.equal(calls[0].body.messages, undefined)
  assert.ok(result.log.some((l) => /\/v1\/responses/.test(l.message)))
  assert.ok(!result.log.some((l) => /\/v1\/messages/.test(l.message)))
})

test('runVmTestChat Codex slot rejects Claude models', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-testchat-codex-reject-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)
  const result = await runVmTestChat({
    projectRoot: root,
    vmId: 'vm-codex-01',
    model: 'claude-haiku-4-5',
    prompt: 'hello',
    baseUrl: 'http://127.0.0.1:9',
    apiKey: 'test-master-key',
  })
  assert.equal(result.ok, false)
  assert.equal(result.error?.code, 'model_not_allowed')
})

test('resolveTestModels(vm_id) returns only GPT ids and responses protocol', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-test-models-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  const view = await resolveTestModels({ projectRoot: root, vmId: 'vm-codex-01' })
  assert.equal(view.platform, 'openai')
  assert.equal(view.protocol, 'openai.responses')
  assert.equal(view.inbound_path, '/v1/responses')
  assert.ok(view.items.length > 0)
  assert.ok(view.items.every((m) => /^(gpt-|codex-)/i.test(m.id)))
  assert.ok(!view.items.some((m) => String(m.id).startsWith('claude-')))
})

test('resolveTestModels refresh merges ChatGPT ids and ignores 401', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-test-models-refresh-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  const merged = await resolveTestModels({
    projectRoot: root,
    vmId: 'vm-codex-01',
    refresh: true,
    nativeCall: async () => ({ models: [{ slug: 'gpt-5.6' }, { slug: 'gpt-5.4' }] }),
  })
  assert.equal(merged.source, 'official_codex_client')
  assert.ok(merged.items.some((m) => m.id === 'gpt-5.6'))
  assert.equal(merged.protocol, 'openai.responses')

  const denied = await resolveTestModels({
    projectRoot: root,
    vmId: 'vm-codex-01',
    refresh: true,
    catalogClientVersion: '0.158.0',
    nativeCall: async () => {
      throw Object.assign(new Error('login required'), { status: 401 })
    },
  })
  assert.equal(denied.source, 'official_codex_client_cache')
  assert.ok(denied.items.every((m) => /^(gpt-|codex-)/i.test(m.id)))
})

test('runVmTestChat Codex ENOENT is not rewritten as wrap cli-hop', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-testchat-codex-enoent-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)
  const model = listTestableModels('openai')[0]?.id || 'gpt-5.5'
  const { baseUrl } = await startLoopbackServer(t, () => ({
    status: 503,
    body: {
      error: {
        code: 'ENOENT',
        message: 'connect ENOENT /opt/kin-gateway/vms/vm-codex-02/run/codex-kernel.sock',
        request_id: 'db05657b-93ea-49e7-a06e-c2b760266061',
      },
    },
  }))
  const result = await runVmTestChat({
    projectRoot: root,
    vmId: 'vm-codex-01',
    model,
    prompt: 'hello',
    baseUrl,
    apiKey: 'test-master-key',
  })
  assert.equal(result.ok, false)
  assert.match(result.error.message, /Codex kernel 未就绪/)
  assert.doesNotMatch(result.error.message, /wrap cli-hop 未就绪/)
})

test('refreshing one account keeps the other account’s upstream models selectable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-test-models-union-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root, 'vm-codex-01')
  seedCodexVm(root, 'vm-codex-02')
  const nativeCall = async ({ vmId }) => ({
    models: [{ slug: vmId === 'vm-codex-01' ? 'gpt-5.4' : 'gpt-5.6', visibility: 'list' }],
  })
  for (const vmId of ['vm-codex-01', 'vm-codex-02'])
    await resolveTestModels({ projectRoot: root, vmId, refresh: true, nativeCall })
  const first = await resolveTestModels({ projectRoot: root, vmId: 'vm-codex-01', refresh: true, nativeCall })
  assert.deepEqual(first.items.map(({ id }) => id), ['gpt-5.4'])
  const batch = await resolveTestModels({ projectRoot: root, platform: 'openai' })
  assert.ok(batch.items.some(({ id }) => id === 'gpt-5.6'))
})

test('only the panel Pelican test crosses both cooldown and stale quota checks on the native path', async t => {
  const { createHandleProtocol } = await import('../../src/lib/protocol/handle-protocol.mjs')
  const { createPanelHandler } = await import('../../src/lib/admin/panel-routes.mjs')
  const { DEFAULT_PELICAN_PROMPT } = await import('../../src/lib/pool/account-health-policy.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-admit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  seedCodexVm(root)
  seedRouting(root)
  const vmId = 'vm-codex-01'
  const file = path.join(root, 'vms', vmId + '.json')
  const vm = JSON.parse(fs.readFileSync(file))
  vm.native_handoff_required = false
  vm.manual_cooldown = { reason: 'manual', until: null }
  vm.codex_limited_until = new Date(Date.now() + 60_000).toISOString()
  fs.writeFileSync(file, JSON.stringify(vm))
  let calls = 0
  let leaked = false
  const deps = {
    cfg: { paths: { project: root }, api_key: 'fixture' },
    requireAuth(req) { req.apiKeyKind = 'master'; return true },
    routingConfig: {},
    requestLog: {
      start(req) {
        if (req.headers['x-kin-manual-test']) leaked = true
        return { request_id: 'loopback', t0: Date.now() }
      },
      finish() {},
    },
    stats: { errors: 0, requests: 0, by_route: {} },
    async readBody(req) {
      let body = ''
      for await (const chunk of req) body += chunk
      return JSON.parse(body)
    },
    json(res, status, body) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    },
    writeSSEHeaders(res) { res.writeHead(200, { 'content-type': 'text/event-stream' }) },
    codexOps: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      async streamCodexKernel({ onEvent }) {
        calls++
        await onEvent('data: {"type":"response.output_text.delta","delta":"test-ok"}\n\n')
        await onEvent('data: {"type":"response.completed","response":{"id":"resp_done","status":"completed"}}\n\n')
        return { ok: true, status: 200, terminalState: 'verified' }
      },
    },
  }
  const panel = createPanelHandler(deps)
  const { handleProtocol } = createHandleProtocol(deps)
  const server = http.createServer((req, res) => req.url.startsWith('/api/')
    ? panel(req, res, new URL(req.url, 'http://localhost'))
    : handleProtocol(req, res, 'openai.responses', req.url))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  deps.cfg.port = server.address().port
  const baseUrl = 'http://127.0.0.1:' + deps.cfg.port
  const send = async prompt => (await fetch(baseUrl + '/api/panel/vms/' + vmId + '/test-chat', {
    method: 'POST', body: JSON.stringify({ model: 'gpt-5.4', prompt, manual_pelican: true, failure_policy: 'keep' }),
  })).json()
  const result = await send(DEFAULT_PELICAN_PROMPT)
  assert.equal(result.data?.ok, true, JSON.stringify(result.data?.error || result.error))
  assert.equal(calls, 1)
  assert.equal(leaked, false)
  assert.equal((await send('other prompt')).data.ok, false)
  const automatic = await runVmTestChat({ projectRoot: root, vmId, baseUrl, apiKey: 'fixture',
    model: 'gpt-5.4', prompt: DEFAULT_PELICAN_PROMPT, failure_policy: 'keep' })
  assert.equal(automatic.ok, false)
  assert.equal(calls, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).manual_cooldown, vm.manual_cooldown)
})
