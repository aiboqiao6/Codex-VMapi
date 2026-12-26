import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { CodexPoolClient } from '../../tools/pool-chat/codex-client.mjs'

// Explicit opt-in: launches only the supplied local Codex binary against a synthetic local provider.
test('real local Codex executes a native tool and resumes its persisted thread through the bridge', { skip: !process.env.POOL_CHAT_TEST_CODEX_BIN, timeout: 45000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-codex-native-'))
  const cwd = path.join(home, 'work'); fs.mkdirSync(cwd)
  fs.writeFileSync(path.join(cwd, 'probe.txt'), 'LOCAL_TOOL_PROBE_42')
  const calls = []
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer synthetic-native-key')
      assert.equal(req.url, '/v1/responses')
      const parts = []; for await (const part of req) parts.push(part)
      const body = JSON.parse(Buffer.concat(parts).toString())
      calls.push(body)
      assert.ok(calls.length <= 4, 'no runaway tool loop')
      const tools = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools || [] : [tool])
      const native = tools.find(tool => tool.name === 'exec_command')
      assert.ok(native, 'official client must advertise its built-in command tool')
      const output = body.input.filter(item => item.type === 'function_call_output')
      const item = calls.length === 3 ? {
        id: 'fc_readonly', type: 'function_call', call_id: 'call_readonly', name: native.name, status: 'completed',
        arguments: JSON.stringify({ cmd: 'printf MUST_NOT_WRITE > should-be-blocked.txt', login: false, max_output_tokens: 1000 }),
      } : output.length ? {
        id: 'msg_' + calls.length, type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
        content: [{ type: 'output_text', text: calls.length === 2 ? 'Native tools completed' : 'Native continuation completed', annotations: [] }],
      } : {
        id: 'fc_probe', type: 'function_call', call_id: 'call_probe', name: native.name, status: 'completed',
        arguments: JSON.stringify({ cmd: 'cat probe.txt; printf TOOL_WRITE_OK > native-output.txt; if printenv POOL_CHAT_CODEX_API_KEY; then exit 73; fi', login: false, max_output_tokens: 1000 }),
      }
      const response = { id: 'resp_' + calls.length, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }, { type: 'response.output_item.added', output_index: 0, item }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }]) res.write('data: ' + JSON.stringify(event) + '\n\n')
      res.end()
    } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: { code: 'fixture_failure' } })); t.diagnostic(error.message) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(home, { recursive: true, force: true }) })
  const options = { home, cwd, codexBin: process.env.POOL_CHAT_TEST_CODEX_BIN, apiKey: 'synthetic-native-key', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, timeoutMs: 18000, sandbox: 'workspace-write' }
  const first = new CodexPoolClient(options)
  const request = { conversationId: 'dsh-task-42', model: 'gpt-6.1-sol', effort: 'high', content: 'Use a command tool to read probe.txt and create native-output.txt.' }
  const result = await first.send(request)
  assert.equal(result.text, 'Native tools completed')
  assert.equal(fs.readFileSync(path.join(cwd, 'native-output.txt'), 'utf8'), 'TOOL_WRITE_OK')
  assert.ok(result.tools.some(item => item.type === 'command_execution' && item.exit_code === 0 && item.aggregated_output.includes('LOCAL_TOOL_PROBE_42')))
  assert.ok(calls[1].input.some(item => item.type === 'function_call_output' && JSON.stringify(item.output).includes('LOCAL_TOOL_PROBE_42')))
  assert.equal(JSON.stringify(result).includes('synthetic-native-key'), false, 'gateway key must not be inherited by native shell tools')
  const second = await new CodexPoolClient(options).send({ ...request, content: 'Continue the same task in read-only mode and summarize.', sandbox: 'read-only' })
  assert.equal(second.thread_id, result.thread_id)
  assert.equal(second.turn, 2)
  assert.equal(second.text, 'Native continuation completed')
  assert.equal(second.sandbox, 'read-only')
  assert.equal(fs.existsSync(path.join(cwd, 'should-be-blocked.txt')), false, 'read-only must be enforced on resumed native threads')
  const rejected = calls.at(-1).input.find(item => item.type === 'function_call_output' && item.call_id === 'call_readonly')
  assert.ok(rejected, 'the attempted write must return a native tool result')
  assert.match(String(rejected.output), /Operation not permitted|Permission denied|Read-only file system/i)
  assert.equal(calls.length, 4)
})
