import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { handleCodexImages } from '../../src/lib/protocol/handle-codex.mjs'
import { CODEX_IMAGE_EDITS_URL, CODEX_IMAGE_GENERATIONS_URL } from '../../src/lib/protocol/codex-models.mjs'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import { loadGptModelPolicy, saveGptModelPolicy } from '../../src/lib/protocol/gpt-model-policy.mjs'
import { resetOpenAIAccountRuntime } from '../../src/lib/pool/openai-account-runtime.mjs'
import { StickyRouter } from '../../src/lib/pool/sticky-router.mjs'
import { readBody } from '../../src/lib/http/respond.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'

const USAGE = {
  input_tokens: 300,
  input_tokens_details: { text_tokens: 100, image_tokens: 200 },
  output_tokens: 1000,
  total_tokens: 1300,
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7])

let root

function writeGptVm(id, { plan = null, account = {} } = {}) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(path.join(dir, id), { recursive: true })
  const vm = { id, name: id, platform: 'openai', family: 'codex', schedulable: true, status: 'running' }
  if (plan) vm.codex = { plan_type: plan }
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(vm))
  fs.writeFileSync(
    path.join(dir, id, 'codex-credentials.json'),
    JSON.stringify({
      accounts: [{ id: `${id}-acc`, access_token: 'at', refresh_token: 'rt', chatgpt_account_id: id, ...account }],
    }),
  )
}

function upstream(status, payload, headers = {}) {
 if (status >= 400) throw Object.assign(new Error(payload?.error?.message || 'client operation failed'),
   { status, code: payload?.error?.code })
 return { body: payload, headers }
}

async function images({ kind = 'generations', body, headers = {}, ops = {}, stickyRouter = null } = {}) {
  const res = { statusCode: 0, body: null, setHeader() {} }
  const logBag = {}
  const stats = { errors: 0, requests: 0, by_route: {} }
  await handleCodexImages({
    req: { headers: { 'user-agent': 'codex_exec/0.163.0', ...headers } },
    res,
    kind,
    body: body ?? { model: 'gpt-image-2.5-flare', prompt: 'a cat', size: '1024x1024' },
    logBag,
    stats,
    json: (_res, status, payload) => {
      res.statusCode = status
      res.body = payload
      return payload
    },
    routing: {},
    projectRoot: root,
    stickyRouter,
    ops,
  })
  return { res, logBag, stats }
}

beforeEach(() => {
  resetOpenAIAccountRuntime()
  openDatabase({ dbPath: ':memory:' })
  loadGptModelPolicy({ force: true })
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-codex-images-'))
})

afterEach(() => {
  closeDatabase()
  loadGptModelPolicy({ force: true })
  fs.rmSync(root, { recursive: true, force: true })
})


test('edits go to the edits endpoint', async () => {
  writeGptVm('vm-a')
  const urls = []
  await images({
    kind: 'edits',
    body: { model: 'gpt-image-2.5-sunburst', prompt: 'x', images: [{ image_url: 'data:image/png;base64,AA==' }] },
    ops: { nativeCall: async (request) => (urls.push(request.kind), upstream(200, { data: [] })) },
  })
  assert.deepEqual(urls, ['image_edit'])
})

test('Free-plan slots never take an Images call', async () => {
  writeGptVm('vm-free', { plan: 'free' })
  writeGptVm('vm-plus', { account: { chatgpt_plan_type: 'plus' } })
  const seen = []
  const { res } = await images({
    ops: {
      nativeCall: async (request) => (seen.push(request.vmId), upstream(200, { data: [] })),
    },
  })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(seen, ['vm-plus'])
})

test('only Free slots → a clear 403 without waiting or calling upstream', async () => {
  writeGptVm('vm-free', { account: { chatgpt_plan_type: 'FREE' } })
  let calls = 0
  const { res, logBag } = await images({ ops: { nativeCall: async () => (calls++, upstream(200, {})) } })
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.error.code, 'image_generation_unavailable')
  assert.equal(logBag.error_code, 'image_generation_unavailable')
  assert.equal(calls, 0)
})

test('a disabled image model is refused before any slot is used', async () => {
  writeGptVm('vm-a')
  saveGptModelPolicy({ image_tools: { 'gpt-image-2.5-sunburst': { enabled: false } } })
  let calls = 0
  const { res } = await images({
    body: { model: 'gpt-image-2.5-sunburst-2026-09-08', prompt: 'x' },
    ops: { nativeCall: async () => (calls++, upstream(200, {})) },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'model_disabled')
  assert.equal(calls, 0)
})

test('a missing or unknown model reaches the upstream unchanged', async () => {
  writeGptVm('vm-a')
  for (const body of [{ prompt: 'x' }, { model: 'gpt-image-9', prompt: 'x' }]) {
    const sent = []
    const { res } = await images({
      body,
      ops: { nativeCall: async (request) => (sent.push(request.body), upstream(200, {})) },
    })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(sent, [body])
  }
})

test('a 429 moves to the next slot', async () => {
  writeGptVm('vm-a')
  writeGptVm('vm-b')
  const seen = []
  const { res } = await images({
    ops: {
      nativeCall: async (request) => {
        const id = request.vmId
        seen.push(id)
        return seen.length === 1
          ? upstream(429, { error: { code: 'usage_limit_reached' } })
          : upstream(200, { data: [] })
      },
    },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(seen.length, 2)
  assert.notEqual(seen[0], seen[1])
})


test('x-codex-image-turn-id keeps an edit turn on the slot that served it', async () => {
  writeGptVm('vm-a')
  writeGptVm('vm-b')
  const stickyRouter = new StickyRouter({ dataDir: path.join(root, 'data'), config: { sticky: { enabled: true } } })
  const seen = []
  const nativeCall = async (request) => (seen.push(request.vmId), upstream(200, { data: [] }))
  const headers = { 'x-codex-image-turn-id': 'img-turn-7' }
  for (let i = 0; i < 4; i++) await images({ headers, stickyRouter, ops: { nativeCall } })
  assert.equal(new Set(seen).size, 1)
})

test('a non-JSON upstream answer is a 502, and upstream errors pass through', async () => {
  writeGptVm('vm-a')
  const bad = await images({ ops: { nativeCall: async () => upstream(200, null, { raw: '<html>' }) } })
  assert.equal(bad.res.statusCode, 502)
  assert.equal(bad.res.body.error.code, 'upstream_invalid_body')
  const rejected = await images({
    ops: { nativeCall: async () => upstream(400, { error: { code: 'moderation_blocked', message: 'no' } }) },
  })
  assert.equal(rejected.res.statusCode, 400)
  assert.equal(rejected.res.body.error.code, 'moderation_blocked')
  assert.equal(rejected.logBag.final_state, 'upstream_error')
})

function protocolHarness(rows, { apiKeyStore = null } = {}) {
  return createHandleProtocol({
    apiKeyStore,
    cfg: { limits: { max_body_bytes: 1 << 20 }, rewrite: { enabled: false }, paths: { project: root } },
    json(res, status, body) {
      res.statusCode = status
      res.body = body
    },
    readBody,
    requireAuth: (req) => {
      req.apiKeyKind = 'managed'
      return true
    },
    requestLog: { start: () => ({ request_id: 'req-img' }), finish: (_ctx, row) => rows.push(row) },
    stats: { errors: 0, requests: 0, by_route: {} },
    groupsRepo: { rateMultiplier: () => 1 },
    routingConfig: {},
  })
}

function fakeRes() {
  return {
    statusCode: 0,
    body: null,
    on(event, fn) {
      if (event === 'finish') this.finish = fn
    },
    once() {},
    off() {},
  }
}

test('the images route converts a multipart edit and logs without base64', async () => {
  writeGptVm('vm-a') // The unmodified official app-server has no direct Images RPC.
  const rows = []
  const { handleImages } = protocolHarness(rows)
  const form = new FormData()
  form.append('model', 'gpt-image-2.5-flare')
  form.append('prompt', 'make it night')
  form.append('image[]', new Blob([PNG]), 'a.png')
  const encoded = new Request('http://local/', { method: 'POST', body: form })
  const req = Readable.from([Buffer.from(await encoded.arrayBuffer())])
  req.headers = { 'content-type': encoded.headers.get('content-type'), 'user-agent': 'codex_exec/0.163.0' }
  const res = fakeRes()
  await handleImages(req, res, '/v1/images/edits', 'edits')
  res.finish()
  assert.equal(res.statusCode, 501)
  assert.equal(res.body.error.code, 'unsupported_official_client_endpoint')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].protocol, 'openai.images')
  assert.equal(rows[0].via, 'codex-images')
  assert.equal(rows[0].model, 'gpt-image-2.5-flare')
  assert.doesNotMatch(JSON.stringify(rows[0].inbound_summary), /base64/)
})

test('the images route rejects a broken multipart edit as a 400', async () => {
  const rows = []
  const { handleImages } = protocolHarness(rows)
  const req = Readable.from([Buffer.from('--x\r\nnope')])
  req.headers = { 'content-type': 'multipart/form-data; boundary=x' }
  const res = fakeRes()
  await handleImages(req, res, '/v1/images/edits', 'edits')
  res.finish()
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'invalid_image_edit')
  assert.equal(rows[0].error_code, 'invalid_image_edit')
})

test('the images route picks slots by the key owner role, like search', async () => {
  writeGptVm('vm-platform')
  writeGptVm('vm-tenant')
  const file = path.join(root, 'vms', 'vm-tenant.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), owner_user_id: 'u1' }))
  const roles = { a1: 'admin', u1: 'user' }
  const apiKeyStore = { users: { getById: (id) => ({ id, role: roles[id] }) } }
  const run = async (userId) => {
    const rows = []
    const { handleImages } = protocolHarness(rows, { apiKeyStore })
    const req = Readable.from([Buffer.from('{"model":"gpt-image-2.5-flare","prompt":"x"}')])
    req.headers = { 'content-type': 'application/json' }
    req.apiKeyRecord = { id: `key-${userId}`, user_id: userId }
    const res = fakeRes()
    await handleImages(req, res, '/v1/images/generations', 'generations')
    res.finish()
    return rows[0]
  }
  assert.equal((await run('a1')).vm_id, 'vm-platform')
  assert.equal((await run('u1')).vm_id, 'vm-tenant')
})

test('the images route reads JSON generations', async () => {
  writeGptVm('vm-a')
  const rows = []
  const { handleImages } = protocolHarness(rows)
  const req = Readable.from([Buffer.from('{"model":"gpt-image-2.5-flare","prompt":"x"}')])
  req.headers = { 'content-type': 'application/json' }
  const res = fakeRes()
  await handleImages(req, res, '/v1/images/generations', 'generations')
  res.finish()
  assert.equal(res.statusCode, 501)
  assert.equal(res.body.error.code, 'unsupported_official_client_endpoint')
  assert.equal(rows[0].model, 'gpt-image-2.5-flare')
})

test('image requests pass through the native client IPC with caller content preserved', async () => {
 writeGptVm('vm-a')
 const calls = []
 const { res } = await images({ ops: { nativeCall: async (request) => {
  calls.push(request); return { body: { created: 1, data: [{ b64_json: 'aGk=' }], usage: USAGE } }
 } } })
 assert.equal(res.statusCode, 200)
 assert.equal(calls[0].kind, 'image_generate')
 assert.equal(calls[0].operation, 'auxiliary')
 assert.deepEqual(calls[0].body, { model: 'gpt-image-2.5-flare', prompt: 'a cat', size: '1024x1024' })
 assert.equal(calls[0].vmId, 'vm-a')
})
