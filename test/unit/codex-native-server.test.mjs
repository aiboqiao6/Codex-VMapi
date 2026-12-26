import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { serveNativeCodex } from '../../src/lib/transport/codex-native-server.mjs'
import { importNativeCodexCredential } from '../../src/lib/transport/codex-native-credentials.mjs'
import { readCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { prepareNativeSocket } from '../../src/lib/transport/codex-native-server.mjs'

const rpc = (socketPath, url, body, token = 'test-token') =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: url, method: body ? 'POST' : 'GET', headers: { 'x-kin-internal-token': token } },
      (res) => {
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, text: data, headers: res.headers }))
      },
    )
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })

test('native streamed failures retain their semantic status and safe RPC diagnostics', async t => {
  const { semanticStatusForStreamError } = await import('../../src/lib/protocol/stream-error-status.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-errors-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'auth.json'), '{}')
  let status = 429
  let replaying = false
  const runtime = await serveNativeCodex({ socket_path: path.join(root, 'native.sock'), internal_token: 'test-token',
    native_home: root, native_binary: '/test/unused' }, { client: {
    activeCount: 0, start: async () => {}, stop: () => {},
    request: async (_request, options) => {
      if (replaying) options.onReplayProgress()
      else await options.onEvent({ type: 'response.created', response: { id: 'fake', output: [] } })
      throw Object.assign(new Error('safe failure'), { code: 'test_failure', status, rpcMethod: 'turn/start' })
    },
  } })
  t.after(() => runtime.close())
  for (status of [429, 504, 400]) {
    replaying = status === 400
    const response = await rpc(path.join(root, 'native.sock'), '/internal/v1/codex/responses', { body: { model: 'test', input: 'go' } })
    assert.equal(response.status, 200, 'SSE headers were already sent')
    if (replaying) {
      assert.match(response.text, /^: compacting replay history\n\n/)
      assert.doesNotMatch(response.text, /response\.created/)
    }
    const error = response.text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(e => e.type === 'error')
    assert.equal(semanticStatusForStreamError(error), status)
    assert.equal(error.error.rpc_method, 'turn/start')
  }
})

test('container restart removes a refused socket but preserves a running listener and unrelated files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-restart-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const socket = path.join(root, 'kernel.sock')
  const server = net.createServer((connection) => connection.end())
  await new Promise((resolve) => server.listen(socket, resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await assert.rejects(prepareNativeSocket(socket), /already listening/)
  assert.equal(fs.lstatSync(socket).isSocket(), true)
  // A refused connection is the only state in which a stale socket can be unlinked.
  await prepareNativeSocket(socket, { probe: async () => 'ECONNREFUSED' })
  assert.equal(fs.existsSync(socket), false)
  fs.writeFileSync(socket, 'not a socket')
  await assert.rejects(prepareNativeSocket(socket), /not a socket/)
  assert.equal(fs.readFileSync(socket, 'utf8'), 'not a socket')
})
test('native IPC authenticates, preserves SSE fields, and routes account RPC without OpenAI credentials', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-ipc-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'auth.json'), '{}')
  const calls = []
  const client = {
    activeCount: 0,
    start: async () => {},
    stop: () => {},
    request: async (request, options) => {
      calls.push(request)
      if (request.operation === 'responses') {
        await options.onEvent({ type: 'response_headers', headers: {
          'x-codex-primary-used-percent': '21',
          'x-codex-primary-window-minutes': '300',
          'authorization': 'must-not-leak', 'set-cookie': 'must-not-leak',
        } })
        await options.onEvent({ type: 'future.event', unknown: { preserved: true } })
        await options.onEvent({ type: 'response.completed', response: { id: 'r1', usage: { output_tokens: 1 } } })
        return { response_id: 'r1' }
      }
      return { source: 'official-client' }
    },
  }
  const socket = path.join(root, 'native.sock')
  const runtime = await serveNativeCodex(
    { socket_path: socket, internal_token: 'test-token', native_home: root, native_binary: '/test/unused', max_request_bytes: 128 },
    { client },
  )
  t.after(() => runtime.close())
  assert.equal((await rpc(socket, '/internal/health', null, 'wrong')).status, 401)
  assert.equal((await rpc(socket, '/internal/health')).status, 200)
  const response = await rpc(socket, '/internal/v1/codex/responses', {
    body: { model: 'test', input: [], client_metadata: { untrusted: 1 }, temperature: 0, max_output_tokens: 16,
      tool_choice: 'required', parallel_tool_calls: false },
    session: { session_id: 'thread-a' },
    options: { system_prompt: 'Gateway addition' },
  })
  assert.equal(response.status, 200)
  assert.match(response.text, /preserved/)
  assert.match(response.text, /response.completed/)
  assert.equal(response.headers['x-codex-primary-used-percent'], '21')
  assert.equal(response.headers.authorization, undefined)
  assert.equal(response.headers['set-cookie'], undefined)
  assert.doesNotMatch(response.text, /response_headers|must-not-leak/)
  assert.equal(calls[0].body.client_metadata, undefined)
  assert.deepEqual(calls[0].body, { model: 'test', input: [] })
  assert.equal(calls[0].gateway_instructions, 'Gateway addition')
  const quota = await rpc(socket, '/internal/v1/codex/account', { operation: 'quota_read' })
  assert.equal(quota.status, 200)
  assert.equal(calls.at(-1).operation, 'quota_read')
  const invalid = await rpc(socket, '/internal/v1/codex/account', { operation: 'invalid' })
  assert.equal(JSON.parse(invalid.text).error.code, 'invalid_account_operation')
  const oversizedAccountRpc = await rpc(socket, '/internal/v1/codex/account', {
    operation: 'quota_read', padding: 'x'.repeat(256),
  })
  assert.equal(oversizedAccountRpc.status, 413)
})

test('credential migration requires a stopped account and native reads never fall back to stale legacy RT', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-auth-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  const vm = { id: 'vm-native', status: 'stopped', codex_backend: 'official_native' }
  fs.writeFileSync(path.join(root, 'vms', 'vm-native.json'), JSON.stringify(vm))
  const account = {
    access_token: 'fake-access',
    refresh_token: 'fake-new-rt',
    id_token: 'fake-id-token',
    chatgpt_account_id: 'fake-account',
  }
  assert.throws(() => importNativeCodexCredential(root, { ...vm, status: 'running' }, account), {
    code: 'native_import_requires_stop',
  })
  const home = importNativeCodexCredential(root, vm, account)
  assert.equal(fs.statSync(path.join(home, 'auth.json')).mode & 0o777, 0o600)
  fs.writeFileSync(
    path.join(root, 'vms', vm.id, 'codex-credentials.json'),
    JSON.stringify({ accounts: [{ refresh_token: 'stale-legacy' }] }),
  )
  assert.equal(readCodexAccounts(root, vm.id)[0].refresh_token, 'fake-new-rt')
  fs.unlinkSync(path.join(home, 'auth.json'))
  assert.deepEqual(readCodexAccounts(root, vm.id), [])
})

test('cache diagnostics travel over private trailers only, not Responses events', async t => {
  const {streamCodexKernel} = await import('../../src/lib/transport/codex-kernel-client.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-ipc-'))
  const socket = path.join(root, 'kernel.sock')
  const token = path.join(root, 'internal.token')
  fs.writeFileSync(token, 'test')
  fs.writeFileSync(path.join(root, 'auth.json'), '{}')
  const cache = { thread:'tools', replay_tokens:500, compact_tokens:120, retention_ms:7200000 }
  const runtime = await serveNativeCodex({socket_path:socket, internal_token:'test', native_binary:'/unused', native_home:root},
    {client:{start:async()=>{}, stop:()=>{}, request:async(_req,{onEvent})=>{
      await onEvent({type:'response.completed',response:{ id:'resp_ok',status:'completed',output:[],usage:{input_tokens:5,output_tokens:1} }})
      return {cache, response_id:'resp_ok'}
    }}})
  t.after(async()=>{ await runtime.close(); fs.rmSync(root,{recursive:true,force:true}) })
  const lines = [], seen = []
  for (const diagnostics of [true,false]) {
    const result = await streamCodexKernel({ exec:{vmId:'vm-01', homeDir:root,vm:{runtime:{codex_kernel_socket:socket,worker_token_file:token,worker_run_dir:root}}},
      envelope:{body:{model:'test',input:'hello'},options:{cache_diagnostics:diagnostics}},
      onCacheDiagnostics:data=>seen.push(data),onEvent:line=>lines.push(line) })
    assert.equal(result.ok,true)
    assert.doesNotMatch(JSON.stringify(result.headers),/x-kin-cache/i)
  }
  assert.deepEqual(seen,[cache])
  assert.doesNotMatch(lines.join(''), /replay_tokens|compact_tokens/)
})
