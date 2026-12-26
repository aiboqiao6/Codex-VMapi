import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { handleCodexSearch } from '../../src/lib/protocol/handle-codex.mjs'
import { readCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { getVm } from '../../src/lib/vm/vm-registry.mjs'
import { resetOpenAIAccountRuntime } from '../../src/lib/pool/openai-account-runtime.mjs'
import { Readable } from 'node:stream'
import { readBody } from '../../src/lib/http/respond.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'

function writeGptVm(root, id, account = {}) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(path.join(dir, id), { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({ id, name: id, platform: 'openai', family: 'codex', schedulable: true, status: 'running' }),
  )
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

async function search(root, { body, headers = {}, ops = {} } = {}) {
  const res = { statusCode: 0, body: null, setHeader() {} }
  const logBag = {}
  const stats = { errors: 0, requests: 0, by_route: {} }
  await handleCodexSearch({
    req: { headers: { 'user-agent': 'codex_exec/0.160.1 (Windows 10.0.26100; x86_64)', ...headers } },
    res,
    body: body ?? { id: 'sess-1', model: 'gpt-6.1-sol', commands: { search_query: [{ q: 'vm2api' }] } },
    logBag,
    stats,
    json: (_res, status, payload) => {
      res.statusCode = status
      res.body = payload
      return payload
    },
    routing: {},
    projectRoot: root,
    ops,
  })
  return { res, logBag, stats }
}

function tempRoot(name) {
  resetOpenAIAccountRuntime()
  return fs.mkdtempSync(path.join(os.tmpdir(), `kin-codex-search-${name}-`))
}


test('search moves to the next GPT slot on a usage-limit 429 and parks the first', async () => {
  const root = tempRoot('failover')
  writeGptVm(root, 'vm-gpt-a')
  writeGptVm(root, 'vm-gpt-b')
  const seen = []
  const nativeCall = async (request) => {
    const account = request.vmId
    seen.push(account)
    if (account === 'vm-gpt-a') {
      return upstream(
        429,
        { error: { code: 'usage_limit_reached', message: 'limit' } },
        { 'x-codex-primary-used-percent': '100', 'x-codex-primary-window-minutes': '300' },
      )
    }
    return upstream(200, { output: 'from b' })
  }
  const { res, logBag } = await search(root, { ops: { nativeCall } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.output, 'from b')
  assert.equal(seen.length, 2)
  assert.equal(seen.at(-1), 'vm-gpt-b')
  assert.equal(logBag.attempt_count, 2)
  assert.equal(logBag.vm_id, 'vm-gpt-b')
  assert.ok(getVm(root, seen[0]).codex.extra.codex_limited_until)
  fs.rmSync(root, { recursive: true, force: true })
})



test('search without a model is rejected before any upstream call', async () => {
  const root = tempRoot('no-model')
  writeGptVm(root, 'vm-gpt-a')
  const nativeCall = async () => assert.fail('no upstream call expected')
  const { res, logBag } = await search(root, { body: { commands: {} }, ops: { nativeCall } })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'model_required')
  assert.equal(logBag.error_code, 'model_required')
  fs.rmSync(root, { recursive: true, force: true })
})

test('search passes a backend 404 through without trying other slots', async () => {
  const root = tempRoot('passthrough')
  writeGptVm(root, 'vm-gpt-a')
  writeGptVm(root, 'vm-gpt-b')
  let calls = 0
  const nativeCall = async () => {
    calls += 1
    return upstream(404, { error: { code: 'not_found', message: 'unknown command' } })
  }
  const { res, logBag } = await search(root, { ops: { nativeCall } })
  assert.equal(calls, 1)
  assert.equal(res.statusCode, 404)
  assert.equal(res.body.error.code, 'not_found')
  assert.equal(logBag.final_state, 'upstream_error')
  fs.rmSync(root, { recursive: true, force: true })
})

test('the alpha/search route authenticates and accepts requests above the former ingress ceiling', async () => {
  const root = tempRoot('route')
  writeGptVm(root, 'vm-gpt-a') // no SOCKS5 bound: the hop must stop at proxy_required
  const rows = []
  const { handleSearch } = createHandleProtocol({
    cfg: { limits: { max_body_bytes: 32 }, rewrite: { enabled: false }, paths: { project: root } },
    json(res, status, body) {
      res.statusCode = status
      res.body = body
    },
    readBody,
    requireAuth: (req) => {
      req.apiKeyKind = 'managed'
      return true
    },
    requestLog: { start: () => ({ request_id: 'req-search' }), finish: (_ctx, row) => rows.push(row) },
    stats: { errors: 0, requests: 0, by_route: {} },
    groupsRepo: { rateMultiplier: () => 1 },
    routingConfig: {},
  })
  const req = Readable.from([Buffer.from('{"model":"gpt-6.1-sol","commands":{"search_query":[{"q":"x"}]}}')])
  req.headers = { 'user-agent': 'codex_exec/0.160.1' }
  const res = {
    statusCode: 0,
    body: null,
    on(event, fn) {
      if (event === 'finish') this.finish = fn
    },
    once() {},
    off() {},
  }
  await handleSearch(req, res, '/v1/alpha/search')
  res.finish()
  assert.equal(res.statusCode, 501)
  assert.equal(res.body.error.code, 'unsupported_official_client_endpoint')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].protocol, 'openai.search')
  assert.equal(rows[0].via, 'codex-search')
  assert.equal(rows[0].model, 'gpt-6.1-sol')
  assert.equal(rows[0].vm_id, 'vm-gpt-a')
  assert.equal(rows[0].api_key_kind, 'managed')
  fs.rmSync(root, { recursive: true, force: true })
})

test('search delegates its JSON and metadata to the official client without passing credentials', async () => {
 const root = tempRoot('native-ipc')
 try {
  writeGptVm(root, 'vm-gpt-a')
  const calls = []
  const { res } = await search(root, { headers: { authorization: 'Bearer private-client-key' },
   ops: { nativeCall: async (request) => { calls.push(request); return { body: { results: [] } } } } })
  assert.equal(res.statusCode, 200)
  assert.equal(calls[0].operation, 'auxiliary')
  assert.equal(calls[0].kind, 'search')
  assert.equal(calls[0].vmId, 'vm-gpt-a')
  assert.doesNotMatch(JSON.stringify(calls), /private-client-key|access_token|refresh_token/)
 } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
