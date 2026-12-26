import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'

for (const pinnedTest of [false, true]) test('restored Claude routes reuse body, account once and guard failed attempts (panel test: ' + pinnedTest + ')', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-protocol-'))
  fs.mkdirSync(path.join(root, 'vms'))
  const accountFile = path.join(root, 'vms', 'vm-test.json')
  fs.writeFileSync(accountFile, JSON.stringify({id: 'vm-test', platform: 'anthropic', family: 'claude', claude_backend: 'original_cli', status: 'running', schedulable: true}))
  const req = new EventEmitter(), res = new EventEmitter()
  req.headers = {'user-agent': 'kin-console-test/1.0', ...(pinnedTest ? {'x-kin-vm': 'vm-test'} : {})}; req.apiKeyKind = 'master'
  req.socket = {remoteAddress: '127.0.0.1'}; res.setHeader = () => {}; res.write = () => {}
  let reads = 0, calls = 0; const logs = []
  const body = {model: 'claude-sonnet-4-6', messages: [{role: 'user', content: 'hello'}], max_tokens: 64}
  const deps = {
    cfg: {paths: {project: root}, limits: {max_body_bytes: 100000}, rewrite: {enabled: false}, intercept: {rules: []}},
    routingConfigPath: path.join(root, 'routing.json'),
    readBody: async () => { reads++; return body }, requireAuth: () => true,
    requestLog: {start: () => ({request_id: 'test-request', t0: Date.now()}), finish: (_ctx, log) => logs.push(log)},
    json: (target, status, output) => { target.statusCode = status; target.body = output; target.emit('finish') },
    writeSSEHeaders: () => {}, apiKeyStore: {}, groupsRepo: {rateMultiplier: () => 1},
    stats: {requests: 0, errors: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0},
    getRoutingConfig: () => ({compatibility: {claude_code_only: false}, health_probe: {enabled: false}}),
    getFailoverRunner: () => ({run: async ({model, onAttempt}) => {
      calls++; assert.equal(model, 'claude-sonnet-4-6')
      assert.equal(typeof onAttempt, 'function', 'failed Claude attempts must enter the account health guard before failover')
      await onAttempt({selected: {vmId: 'vm-test'}, result: {ok: false, status: 503, error: {code: 'serverOverloaded'}}})
      return {ok: true, status: 200, terminalState: 'verified', body: {id: 'msg-test', type: 'message', role: 'assistant', model,
        content: [{type: 'text', text: 'hello back'}], stop_reason: 'end_turn', usage: {input_tokens: 3, output_tokens: 4}}}
    }}),
  }
  try {
    await createHandleProtocol(deps).handleProtocol(req, res, 'anthropic.messages', '/v1/messages')
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.content[0].text, 'hello back')
    assert.equal(reads, 1); assert.equal(calls, 1); assert.equal(logs.length, 1)
    const saved = JSON.parse(fs.readFileSync(accountFile, 'utf8'))
    assert.equal(saved.account_health.failure_kind, 'overloaded')
    assert.equal(saved.account_health.status, pinnedTest ? 'review_required' : 'testing')
    if (pinnedTest) assert.ok(Date.parse(saved.account_health.next_test_at) > Date.now(), 'failed panel test cools down')
    assert.equal(saved.schedulable, true, 'automatic guard preserves the operator switch')
  } finally { fs.rmSync(root, {recursive: true, force: true}) }
})
