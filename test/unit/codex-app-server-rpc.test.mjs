import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { CodexAppServerRpc } from '../../src/lib/transport/codex-app-server-rpc.mjs'

function fixture() {
  const child = new EventEmitter()
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough()
  child.kill = () => child.emit('exit', 0)
  const sent = [], options = []
  let buffer = ''
  child.stdin.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const end = buffer.indexOf('\n'); if (end < 0) break
      sent.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1)
    }
  })
  const rpc = new CodexAppServerRpc({ binary: '/official/bin/codex', home: '/account/.codex',
    cwd: '/account/workspace', proxy: 'http://proxy.invalid:8080',
    spawn: (...args) => { options.push(args); return child } })
  const receive = (message) => child.stdout.write(JSON.stringify(message) + '\n')
  return { rpc, child, sent, options, receive }
}
test('RPC timeouts identify the safe method without replaying the operation', async t => {
  const f = fixture(); t.after(() => f.rpc.stop())
  const ready = f.rpc.start(); await new Promise(resolve => setImmediate(resolve))
  f.receive({ id: f.sent[0].id, result: {} }); await ready
  const keepAlive = setInterval(() => {}, 1000); t.after(() => clearInterval(keepAlive))
  await assert.rejects(f.rpc.call('turn/start', {}, { timeoutMs: 5 }), error => {
    assert.equal(error.code, 'codex_rpc_timeout')
    assert.equal(error.rpcMethod, 'turn/start')
    assert.equal(error.rpcFailureKind, 'timeout')
    return true
  })
  assert.equal(f.sent.filter(message => message.method === 'turn/start').length, 1)
})

test('official process uses app-server initialization and preserves its returned identity', async (t) => {
  const f = fixture(); t.after(() => f.rpc.stop())
  const ready = f.rpc.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.options[0][0], '/official/bin/codex')
  assert.deepEqual(f.options[0][1].slice(0, 3), ['app-server', '--listen', 'stdio://'])
  const initialized = f.sent[0]
  assert.equal(initialized.method, 'initialize')
  assert.deepEqual(initialized.params, {
    clientInfo: { name: 'Codex-VMapi', title: 'Codex-VMapi', version: '1.0.0' },
    capabilities: { experimentalApi: true, requestAttestation: false, mcpServerOpenaiFormElicitation: false,
      optOutNotificationMethods: null },
  })
  assert.doesNotMatch(JSON.stringify(initialized), /codex-tui|1\.3\.133/)
  f.receive({ id: initialized.id, result: { userAgent: 'official generated identity', platformOs: 'linux' } })
  await ready
  assert.ok(f.options[0][1].includes('features.shell_tool=false'),
    'a gateway relay must not expose a native shell without an execution environment')
  assert.equal(f.rpc.identity.userAgent, 'official generated identity')
  assert.equal(f.sent.at(-1).method, 'initialized')
  assert.equal(f.options[0][2].env.HTTPS_PROXY, 'http://proxy.invalid:8080')
  assert.equal(f.options[0][2].env.CODEX_HOME, '/account/.codex')
})

test('RPC correlates interleaved responses and delivers server calls without executing them', async (t) => {
  const f = fixture(); t.after(() => f.rpc.stop())
  const ready = f.rpc.start(); await new Promise((resolve) => setImmediate(resolve))
  f.receive({ id: f.sent[0].id, result: { userAgent: 'official' } }); await ready
  const a = f.rpc.call('account/read', {}), b = f.rpc.call('model/list', {})
  await new Promise((resolve) => setImmediate(resolve))
  const aa = f.sent.find((m) => m.method === 'account/read'), bb = f.sent.find((m) => m.method === 'model/list')
  const requested = new Promise((resolve) => f.rpc.once('request', resolve))
  f.receive({ id: 'tool-1', method: 'item/tool/call', params: { tool: 'client_tool' } })
  assert.equal((await requested).params.tool, 'client_tool')
  f.receive({ id: bb.id, result: { data: [1] } }); f.receive({ id: aa.id, result: { account: 'a' } })
  assert.deepEqual(await a, { account: 'a' }); assert.deepEqual(await b, { data: [1] })
  assert.equal(f.rpc.listenerCount('request'), 0, 'once handlers must be removed after delivery')
})

test('process failure rejects pending RPC without replaying upstream operations', async (t) => {
  const f = fixture(); t.after(() => f.rpc.stop())
  const ready = f.rpc.start(); await new Promise((resolve) => setImmediate(resolve))
  f.receive({ id: f.sent[0].id, result: {} }); await ready
  const operation = f.rpc.call('account/read', { refreshToken: true })
  const rejected = assert.rejects(operation, { code: 'codex_process_exited' })
  f.child.emit('exit', 1); await rejected
  assert.equal(f.options.length, 1)
})

test('RPC validation failures retain a safe category and method without exposing provider diagnostics', async (t) => {
  const f = fixture(); t.after(() => f.rpc.stop())
  const ready = f.rpc.start(); await new Promise((resolve) => setImmediate(resolve))
  f.receive({ id: f.sent[0].id, result: {} }); await ready
  const request = f.rpc.call('thread/start', {})
  const rejected = assert.rejects(request, (error) => {
    assert.equal(error.rpcMethod, 'thread/start'); assert.equal(error.rpcFailureKind, 'tool_namespace_reserved')
    assert.doesNotMatch(error.message, /private-tool-name/)
    return true
  })
  await new Promise((resolve) => setImmediate(resolve))
  f.receive({ id: f.sent.at(-1).id, error: { code: -32602, message: 'dynamic tool namespace is reserved: mcp__private-tool-name' } })
  await rejected
})
