import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { handleCodexProtocol, runCodexKernelHop } from '../../src/lib/protocol/handle-codex.mjs'
import { toCodexResponses } from '../../src/lib/protocol/codex-convert.mjs'
import { CodexAppServerHost } from '../../src/lib/transport/codex-app-server-host.mjs'

// Opt in with a local unmodified 0.177.3 binary. No account or real provider needed.
const binary = process.env.TEST_TOOL_CONTEXT_BINARY
const message = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] })

for (const [count, persistent, compact, ultra] of [[1, false], [2, false], [1, true], [1, true, true], [1, false, false, true]]) {
  test(ultra ? 'Ultra queues an agent message after a pending external tool result' : compact ? 'Astra compaction and next window leave the pending native tool intact' :
    `native client queues context after ${count} tool result(s) without replay${persistent ? ' in Persistent' : ''}`,
    { skip: !binary, timeout: 60000 }, async t => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-context-'))
      t.after(() => fs.rmSync(home, { recursive: true, force: true }))
      const inputs = []
      const calls = Array.from({ length: count }, (_, i) => ({
        type: 'function_call', id: 'fc_' + i, name: 'echo', call_id: 'c' + i, arguments: '{}',
      }))
      const server = http.createServer(async (req, res) => {
        try {
          assert.equal(req.url, '/v1/responses')
          const bytes = []
          for await (const chunk of req) bytes.push(chunk)
          const wire = JSON.parse(Buffer.concat(bytes).toString())
          inputs.push(wire.input)
          assert.ok(inputs.length <= (compact ? 4 : 2))
          if (compact && inputs.length === 2)
            assert.ok(!wire.tools?.some(tool => tool.name === 'echo'), 'summary exposed caller tool')
          const output = inputs.length === 1 ? calls : [
            { id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
          ]
          const response = { id: 'resp_' + inputs.length, object: 'response', output, status: 'completed',
            usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } }
          const start = { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } }
          const events = [start]
          for (const [output_index, item] of output.entries()) {
            events.push({ type: 'response.output_item.added', item, output_index })
            events.push({ type: 'response.output_item.done', item, output_index })
          }
          events.push({ type: 'response.completed', response })
          if (count === 2 && inputs.length === 1) {
            // Exercise the actual gateway timer. The silent gap exceeds the CLI's
            // 20s deadline, so success requires an SSE event the CLI recognizes.
            return await serveIdleTurn(home, req, res, events)
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          for (const event of events) res.write('data: ' + JSON.stringify(event) + '\n\n')
          res.end()
        } catch (error) {
          t.diagnostic(error.message)
          if (!res.headersSent) res.writeHead(500)
          res.end()
        }
      })
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      t.after(() => { server.closeAllConnections(); server.close() })
      fs.writeFileSync(path.join(home, 'config.toml'), `model_provider = "mock"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 20000
supports_websockets = false
`)
      const host = new CodexAppServerHost({ binary, home, cwd: home, requestMs: 45000 })
      t.after(() => host.stop())
      const events = []
      const request = (input, extra = {}, index = 5, kind = 'turn') => {
        const model = 'gpt-6.3-astra'
        const body = { model, tools: [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }],
          input, ...extra }
        if (persistent) {
          body.reasoning = { effort: 'disabled', summary: 'auto', context: 'all_turns' }
          if (!extra.previous_response_id)
            body.client_metadata = { 'x-codex-turn-metadata': JSON.stringify({ model, reasoning_effort: 'persistent' }) }
        }
        if (ultra) {
          body.reasoning = { effort: 'xhigh' }
          body.client_metadata = { 'x-codex-turn-metadata': JSON.stringify({ model, reasoning_effort: 'ultra' }) }
        }
        const converted = persistent || ultra ? toCodexResponses('openai.responses', body).body : body
        const send = (thread_id, payload) => host.request({ operation: 'responses', thread_id, body: payload },
          { onEvent: event => events.push(event) })
        if (!compact) return send('offline', converted)
        const headers = { 'x-codex-turn-metadata': JSON.stringify({ request_kind: kind, window_number: index,
          context_window_id: '01a2a429-b1f9-7651-8f43-51c19c3d5ed' + index }) }
        const session = { session_id: 'offline', input_format: 'openai.responses' }
        return runCodexKernelHop({ args: { body: converted, envelope: { headers, session, body: converted } },
          hop: async ({ envelope }) => ({ ok: true, status: 200, ...await send(envelope.session.session_id, envelope.body) }) })
      }
      const first = await request([message('user', 'task')])
      const tail = [message('developer', 'context update'), message('user', 'continue')]
      if (ultra) tail.push({ type: 'agent_message', id: 'amsg_01a2b0e5-fbed-7c92-ab89-2d1244965b34',
        author: '/root/mock', recipient: '/root', content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER' },
          { type: 'encrypted_content', encrypted_content: 'offline' }] })
      const results = calls.map(({ call_id }) => ({ type: 'function_call_output', call_id, output: 'result-' + call_id }))
      if (compact) {
        const summary = await request([message('user', 'task'), ...calls, ...results, message('user', 'summarize')], {}, 5, 'compaction')
        assert.equal(summary.cache.thread, 'new')
        const next = await request([message('user', 'summary'), message('developer', 'current time')], {}, 6)
        assert.equal(next.cache.thread, 'new')
        assert.equal(inputs.length, 3)
        assert.equal([...host.sessions.values()][0].expected.size, 1)
      }
      const second = await request([...results, ...tail], { previous_response_id: first.response_id })
      assert.equal(second.cache.thread, 'reuse')
      if (ultra) assert.equal([...host.sessions.values()][0].normalized.effort, 'ultra')
      if (persistent) assert.equal([...host.sessions.values()][0].normalized.effort, 'persistent')
      assert.equal(second.cache.replay_tokens, 0)
      assert.equal(inputs.length, compact ? 4 : 2)
      assert.deepEqual(inputs.at(-1).slice(0, inputs[0].length), inputs[0])
      const delta = inputs.at(-1).slice(inputs[0].length)
      assert.deepEqual(delta.slice(0, count).map(item => item.call_id), calls.map(item => item.call_id))
      assert.deepEqual(delta.slice(count).map(({ id, ...item }) => item.type === 'agent_message' ? { id, ...item } : item), [...results, ...tail])
      assert.deepEqual(events.at(-1).response.output.map(item => item.role), ['assistant'])
      assert.equal(events.at(-1).response.usage.total_tokens, 25)
    })
}

async function serveIdleTurn(home, req, res, events) {
  const id = 'vm-test'
  const dir = path.join(home, 'vms', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(dir + '.json', JSON.stringify({
    id, name: id, platform: 'openai', family: 'codex', schedulable: true, status: 'running', has_token: true,
  }))
  fs.writeFileSync(path.join(dir, 'codex-credentials.json'), JSON.stringify({
    accounts: [{ id, access_token: 'fixture', refresh_token: 'fixture', chatgpt_account_id: id }],
  }))
  const body = { model: 'gpt-5.4', input: 'fixture', stream: true }
  req.apiKeyKind = 'user'
  await handleCodexProtocol({
    req, res, protocol: 'openai.responses', ctx: { path: '/v1/responses', body }, inbound: body,
    projectRoot: home, stats: { errors: 0, requests: 0, by_route: {} }, logBag: {},
    writeSSEHeaders: response => response.writeHead(200, { 'Content-Type': 'text/event-stream' }),
    json: (response, status, payload) => response.writeHead(status).end(JSON.stringify(payload)),
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async () => ({ ok: true }),
      async streamCodexKernel({ onEvent }) {
        for (const event of events) {
          await onEvent('data: ' + JSON.stringify(event))
          await onEvent('')
          if (event.type === 'response.created') await new Promise(resolve => setTimeout(resolve, 23000))
        }
        return { ok: true, status: 200, body: events.at(-1).response }
      },
    },
  })
}
