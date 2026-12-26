import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractCallerSession } from '../../src/lib/identity/identity-rewrite.mjs'
import { toCodexResponses } from '../../src/lib/protocol/codex-convert.mjs'
import { CodexAppServerHost } from '../../src/lib/transport/codex-app-server-host.mjs'

const binary = process.env.TEST_TOOL_CONTEXT_BINARY
const catalog = process.env.TEST_MODELS
const model = 'gpt-6.3-astra'

// Run in a network namespace with only loopback and the official 0.177.3 catalog.
// The mock issues one synthetic collaboration call. No live credentials or inference.
test('Ultra delegates a synthetic task and the resulting child request survives a second bridge', {
  skip: !binary || !catalog, timeout: 30000,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-ultra-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const wires = []
  const child = Promise.withResolvers()
  const server = http.createServer(async (req, res) => {
    try {
      const bytes = []
      for await (const chunk of req) bytes.push(chunk)
      const body = JSON.parse(Buffer.concat(bytes))
      const headers = req.headers
      const meta = JSON.parse(headers['x-codex-turn-metadata'])
      const entry = { body, headers, meta }
      wires.push(entry)
      const index = wires.length
      assert.ok(index <= 5)
      const output = index === 1
        ? [{ type: 'function_call', id: 'fc_mock', namespace: 'collaboration', name: 'spawn_agent',
          call_id: 'call_mock', arguments: JSON.stringify({ task_name: 'mock', message: 'synthetic' }) }]
        : [{ type: 'message', id: 'msg_' + index, role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }]
      const response = { id: 'resp_' + index, object: 'response', status: 'completed', output,
        usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const event of [
        { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
        { type: 'response.output_item.added', item: output[0], output_index: 0 },
        { type: 'response.output_item.done', item: output[0], output_index: 0 },
        { type: 'response.completed', response },
      ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
      res.end()
      if (headers['x-openai-subagent'] === 'collab_spawn') child.resolve(entry)
    } catch (error) {
      t.diagnostic(error.message)
      res.destroy()
      child.reject(error)
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  fs.writeFileSync(path.join(home, 'config.toml'), `model_catalog_json = ${JSON.stringify(path.resolve(catalog))}
model_provider = "mock"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
supports_websockets = false
`)
  const host = new CodexAppServerHost({ binary, home, cwd: home, requestMs: 15000 })
  t.after(() => host.stop())
  const initial = toCodexResponses('openai.chat', { model, reasoning_effort: 'ultra',
    messages: [{ role: 'user', content: 'offline task' }] })
  const send = (thread_id, body) => host.request({ operation: 'responses', thread_id, body }, { onEvent() {} })
  const [first, delegated] = await Promise.all([send('outer', initial.body), child.promise])
  assert.equal(first.cache.thread, 'new')
  assert.equal(wires[0].meta.reasoning_effort, 'ultra')
  assert.ok(wires.some(w => w.meta.agent_name === '/root' && w.body.input.some(i =>
    i.type === 'function_call_output' && i.call_id === 'call_mock')))
  assert.equal(delegated.headers['session-id'], wires[0].headers['session-id'])
  assert.notEqual(extractCallerSession(delegated), extractCallerSession(wires[0]))
  const task = delegated.body.input.find(i => i.type === 'agent_message')
  assert.ok(task.content.some(p => p.type === 'encrypted_content'))
  const converted = toCodexResponses('openai.responses', delegated.body).body
  assert.equal(converted.reasoning.effort, 'ultra')
  assert.equal(converted.client_metadata, undefined)
  await send(extractCallerSession(delegated), converted)
  const replay = wires.at(-1)
  assert.equal(replay.meta.reasoning_effort, 'ultra')
  assert.deepEqual(replay.body.input.find(i => i.type === 'agent_message'), task)
})
