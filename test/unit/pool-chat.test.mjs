import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { PoolChatClient } from '../../tools/pool-chat/client.mjs'
import { install } from '../../tools/pool-chat/install.mjs'

async function fixture(t, respond) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-chat-test-'))
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const call = { path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) }
    calls.push(call)
    await respond(call, res, calls.length)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  const client = new PoolChatClient({ home, baseUrl, apiKey: 'synthetic-pool-key', timeoutMs: 3000 })
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(home, { recursive: true, force: true }) })
  return { home, calls, baseUrl, client }
}
const request = (content = 'hello', conversationId = 'agent-task-42') => ({ model: 'gpt-fixture', effort: 'high', content, conversationId })
const completed = (text = 'fixture answer') => ({ id: 'resp-fixture', status: 'completed', output: [
  { type: 'reasoning', encrypted_content: 'fake-encrypted-context', summary: [] },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
], usage: { input_tokens: 5, output_tokens: 3 } })
function sse(res, response = completed()) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write('event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"fixture answer"}\r\n\r\n')
  res.end('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\ndata: [DONE]\n\n')
}

test('full conversation survives new clients/processes and retains encrypted reasoning', async t => {
  const f = await fixture(t, (_call, res) => sse(res))
  const events = []
  const first = await f.client.send({ ...request(), onEvent: event => events.push(event) })
  assert.equal(first.text, 'fixture answer')
  assert.equal(first.turn, 1)
  assert.equal(first.conversation_id, 'agent-task-42')
  assert.equal(first.usage.input_tokens, 5)
  const second = new PoolChatClient({ home: f.home, baseUrl: f.baseUrl + '/', apiKey: 'synthetic-pool-key' })
  assert.equal((await second.send(request('next question'))).turn, 2)
  assert.equal(f.calls[0].path, '/v1/responses')
  assert.equal(f.calls[0].headers.authorization, 'Bearer synthetic-pool-key')
  assert.equal(f.calls[0].headers['session-id'], f.calls[1].headers['session-id'])
  assert.deepEqual(f.calls[1].body.input, [
    { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ...completed().output, { role: 'user', content: [{ type: 'input_text', text: 'next question' }] },
  ])
  assert.equal(f.calls[1].body.previous_response_id, undefined)
  assert.deepEqual(f.calls[1].body.reasoning, { effort: 'high' })
  assert.equal(f.calls[1].body.store, false)
  assert.ok(events.some(event => event.type === 'response.output_text.delta'))
  const history = await second.history('agent-task-42')
  assert.equal(history.turns.length, 2)
  assert.equal(JSON.stringify(history).includes('synthetic-pool-key'), false)
  assert.equal(fs.statSync(f.home).mode & 0o777, 0o700)
})

test('cache and sticky session are isolated by conversation, API key and gateway', async t => {
  const f = await fixture(t, (_call, res) => sse(res))
  await f.client.send(request('first', '../../not-a-path'))
  await f.client.send(request('different', 'task-b'))
  const other = new PoolChatClient({ home: f.home, baseUrl: f.baseUrl, apiKey: 'different-fake-key' })
  await other.send(request('separate', '../../not-a-path'))
  assert.ok(f.calls.every(call => call.body.input.length === 1))
  assert.equal(new Set(f.calls.map(call => call.headers['session-id'])).size, 3)
  const otherGateway = new PoolChatClient({ home: f.home, baseUrl: 'http://127.0.0.1:1', apiKey: 'synthetic-pool-key' })
  assert.equal((await otherGateway.history('../../not-a-path')).turns.length, 0)
  assert.equal((await f.client.list()).length, 2)
})

test('incomplete streams do not commit partial history or resend automatically; explicit recovery works', async t => {
  const f = await fixture(t, (_call, res, n) => {
    if (n > 1) return sse(res)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')
  })
  await assert.rejects(f.client.send(request()), { code: 'incomplete_response' })
  assert.equal((await f.client.history('agent-task-42')).turns.length, 0)
  await assert.rejects(f.client.send(request()), { code: 'pending_turn' })
  assert.equal(f.calls.length, 1)
  await f.client.recover('agent-task-42')
  assert.equal((await f.client.send(request('explicit retry'))).turn, 1)
})

test('HTTP rejection clears the pending turn, errors redact credentials and do not retry', async t => {
  const f = await fixture(t, (_call, res) => {
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'rate_limit', message: 'echo synthetic-pool-key' } }))
  })
  await assert.rejects(f.client.send(request()), error => {
    assert.equal(error.status, 429); assert.equal(error.code, 'rate_limit')
    assert.equal(error.message.includes('synthetic-pool-key'), false); return true
  })
  assert.equal((await f.client.history('agent-task-42')).pending, null)
  assert.equal(f.calls.length, 1)
})

test('same conversation is locked for the whole request; other ids can run concurrently', async t => {
  let release, admitted
  const waiting = new Promise(resolve => { admitted = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const f = await fixture(t, async (_call, res, n) => { if (n === 1) { admitted(); await gate }; sse(res) })
  const first = f.client.send(request())
  await waiting
  try {
    await assert.rejects(f.client.send(request('overlap')), { code: 'conversation_busy' })
    assert.equal((await f.client.send(request('independent', 'other'))).turn, 1)
  } finally { release() }
  assert.equal((await first).turn, 1)
})

test('timeout preserves uncertain request for recovery and never commits', async t => {
  const f = await fixture(t, (_call, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders() })
  const client = new PoolChatClient({ home: f.home, baseUrl: f.baseUrl, apiKey: 'synthetic-pool-key', timeoutMs: 80 })
  await assert.rejects(client.send(request()), { code: 'request_timeout' })
  const history = await client.history('agent-task-42')
  assert.equal(history.turns.length, 0)
  assert.ok(history.pending)
})

function cli(args, env = {}, input = '') {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.resolve('tools/pool-chat/cli.mjs'), ...args], { env: { ...process.env, POOL_CHAT_ENGINE: 'chat', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => resolve({ code, stdout, stderr })); child.stdin.end(input)
  })
}

test('CLI configure once then four parameters suffice; JSONL continues after an invalid line', async t => {
  const f = await fixture(t, (_call, res) => sse(res))
  const env = { POOL_CHAT_HOME: f.home, POOL_CHAT_API_KEY: '' }
  let out = await cli(['configure', '--base-url', f.baseUrl, '--api-key-stdin'], env, 'synthetic-pool-key\n')
  assert.equal(out.code, 0, out.stderr)
  assert.equal(out.stdout.includes('synthetic-pool-key'), false)
  assert.equal(fs.statSync(path.join(f.home, 'config.json')).mode & 0o777, 0o600)
  out = await cli(['send', '--model', 'gpt-fixture', '--effort', 'high', '--content', 'question', '--conversation-id', 'agent-cli'], env)
  assert.equal(out.code, 0, out.stderr)
  assert.equal(JSON.parse(out.stdout).text, 'fixture answer')
  out = await cli(['serve'], env, '{bad json}\n' + JSON.stringify({ id: 'request-2', model: 'gpt-fixture', effort: 'low', content: 'next', conversation_id: 'agent-cli' }) + '\n')
  assert.equal(out.code, 0, out.stderr)
  const lines = out.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].ok, false)
  assert.equal(lines[1].id, 'request-2')
  assert.equal(lines[1].result.turn, 2)
  assert.equal(f.calls[1].body.input.length, 4)
})

test('SSE handles split UTF-8, CRLF and multiline data; terminal output is authoritative', async t => {
  const f = await fixture(t, async (_call, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = { type: 'response.completed', response: completed('你好 🌍') }
    const bytes = Buffer.from(': comment\r\ndata: ' + JSON.stringify(event, null, 1).split('\n').join('\r\ndata: ') + '\r\n\r\n')
    for (let i = 0; i < bytes.length; i += 2) { res.write(bytes.subarray(i, i + 2)); await new Promise(resolve => setImmediate(resolve)) }
    res.end()
  })
  assert.equal((await f.client.send(request())).text, '你好 🌍')
})

test('JSON response fallback completes; explicit failure clears pending and can be retried manually', async t => {
  const f = await fixture(t, (_call, res, n) => {
    if (n === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.end('data: {"type":"response.failed","response":{"error":{"code":"serverOverloaded"}}}\n\n')
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(completed('JSON answer')))
  })
  await assert.rejects(f.client.send(request()), { code: 'serverOverloaded' })
  assert.equal((await f.client.history('agent-task-42')).pending, null)
  assert.equal((await f.client.send(request())).text, 'JSON answer')
})

test('redirects do not forward credentials; uncertain requests require recovery', async t => {
  let redirected = 0
  const target = http.createServer((_req, res) => { redirected++; res.end('{}') })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => target.close(resolve)))
  const f = await fixture(t, (_call, res) => { res.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/v1/responses` }); res.end() })
  await assert.rejects(f.client.send(request()), { code: 'network_error' })
  assert.equal(redirected, 0)
  assert.ok((await f.client.history('agent-task-42')).pending)
})

test('invalid input, corrupt cache and symlinked history fail before network access', async t => {
  const f = await fixture(t, (_call, res) => sse(res))
  await assert.rejects(f.client.send({ ...request(), effort: 'bogus' }), { code: 'invalid_input' })
  await assert.rejects(f.client.send({ ...request(), content: '' }), { code: 'invalid_input' })
  const file = f.client.store.file('agent-task-42')
  fs.writeFileSync(file, '{bad json}', { mode: 0o600 })
  await assert.rejects(f.client.send(request()), { code: 'invalid_cache' })
  fs.unlinkSync(file)
  fs.symlinkSync(path.join(f.home, 'outside.json'), file)
  await assert.rejects(f.client.send(request()), { code: 'invalid_cache' })
  assert.equal(f.calls.length, 0)
  assert.equal(fs.existsSync(path.join(f.home, 'outside.json')), false)
})

test('cancellation keeps pending; completed history is not contaminated by a failed later turn', async t => {
  let entered
  const admitted = new Promise(resolve => { entered = resolve })
  const f = await fixture(t, (_call, res, n) => {
    if (n === 1) return sse(res)
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); entered()
  })
  await f.client.send(request())
  const controller = new AbortController()
  const waiting = f.client.send({ ...request('second'), signal: controller.signal })
  await admitted; controller.abort()
  await assert.rejects(waiting, { code: 'request_cancelled' })
  const state = await f.client.history('agent-task-42')
  assert.equal(state.turns.length, 1)
  assert.equal(state.pending.input[0].content[0].text, 'second')
  await f.client.recover('agent-task-42')
  assert.equal((await f.client.history('agent-task-42')).turns.length, 1)
})

test('CLI stdin, text and content file preserve literal shell characters; recover is explicit', async t => {
  const f = await fixture(t, (_call, res) => sse(res))
  const env = { POOL_CHAT_HOME: f.home, POOL_CHAT_BASE_URL: f.baseUrl, POOL_CHAT_API_KEY: 'synthetic-pool-key' }
  const prompt = 'line one\n$(not-a-command) `literal`\n你好'
  const args = ['send', '--model', 'gpt-fixture', '--effort', 'low', '--conversation-id', 'stdin']
  let out = await cli([...args, '--stdin', '--text'], env, prompt)
  assert.equal(out.code, 0, out.stderr)
  assert.equal(out.stdout, 'fixture answer\n')
  assert.equal(f.calls[0].body.input[0].content[0].text, prompt)
  const file = path.join(f.home, 'prompt.txt'); fs.writeFileSync(file, prompt)
  out = await cli([...args, '--content-file', file], env)
  assert.equal(out.code, 0, out.stderr)
  assert.equal(f.calls[1].body.input.at(-1).content[0].text, prompt)
  out = await cli(['recover', '--conversation-id', 'stdin'], env)
  assert.equal(out.code, 1)
  assert.equal(JSON.parse(out.stderr).error.code, 'invalid_arguments')
})

test('local installer provides a cwd-independent dsh launcher and preserves unrelated configuration', async t => {
  const f = await fixture(t, (_call, res) => sse(res))
  const prefix = path.join(f.home, 'local prefix with spaces')
  const dshHome = path.join(f.home, 'dsh'), codexHome = path.join(f.home, 'codex')
  fs.mkdirSync(dshHome)
  fs.writeFileSync(path.join(dshHome, 'existing-setting'), 'keep me')
  const out = install({ prefix, dshHome, codexHome })
  assert.equal(out.skills.length, 2)
  const installed = await new Promise(resolve => {
    const child = spawn(path.join(dshHome, 'skills', 'pool-chat', 'scripts', 'pool-chat'), ['send', '--model', 'gpt-fixture', '--effort', 'high', '--conversation-id', 'dsh-installed', '--content', 'question'], { cwd: os.tmpdir(), env: { ...process.env, POOL_CHAT_ENGINE: 'chat', POOL_CHAT_HOME: f.home, POOL_CHAT_BASE_URL: f.baseUrl, POOL_CHAT_API_KEY: 'synthetic-pool-key', PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
  assert.equal(installed.code, 0, installed.stderr)
  assert.equal(JSON.parse(installed.stdout).text, 'fixture answer')
  assert.equal(fs.readFileSync(path.join(dshHome, 'existing-setting'), 'utf8'), 'keep me')
  assert.equal(install({ prefix, dshHome, codexHome }).runtime, out.runtime)
  fs.writeFileSync(out.command, 'unrelated command')
  assert.throws(() => install({ prefix, dshHome, codexHome }), /not managed/)
})
