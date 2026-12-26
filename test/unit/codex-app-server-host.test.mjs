import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { CodexAppServerHost } from '../../src/lib/transport/codex-app-server-host.mjs'

const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
const usage = { inputTokens: 5, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 8 }
function fixture(t, options = {}) {
  class Rpc extends EventEmitter {
    calls = []; replies = []; count = 0
    async start() { return { userAgent: 'unmodified official' } }
    stop() { this.emit('failure', new Error('stopped')) }
    async call(method, params) {
      this.calls.push({ method, params })
      if (method === 'thread/start') return { thread: { id: `th-${++this.count}` } }
      if (method === 'turn/start') { this.emit('notification', { method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'turn' } } }); return { turn: { id: 'turn' } } }
      if (method === 'account/rateLimits/read') return { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 41, windowDurationMins: 300, resetsAt: 1900000000 } },
        rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'credit', resetType: 'codexRateLimits', status: 'available', expiresAt: 1900000000 }] } }
      if (method === 'account/rateLimitResetCredit/consume') return { outcome: 'alreadyRedeemed' }
      return {}
    }
    async reply(id, result) { this.replies.push({ id, result }) }
    async reject(id) { this.replies.push({ id, rejected: true }) }
  }
  const rpc = new Rpc(), host = new CodexAppServerHost({ rpc, cwd: '/empty', toolWaitMs: 1000, requestMs: 10000, ...options })
  t.after(() => host.stop())
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const notify = (method, params = {}) => rpc.emit('notification', { method, params: { threadId: 'th-1', turnId: 'turn', ...params } })
  let upstreamCount = 0
  const complete = (output) => {
    for (const item of output) notify('rawResponseItem/completed', { item })
    notify('rawResponse/completed', { responseId: ++upstreamCount === 1 ? 'upstream' : `upstream-${upstreamCount}`, usage })
  }
  return { host, rpc, tick, notify, complete }
}

test('gateway instructions stay pinned across delta continuations while new sessions use updated settings', async t => {
  const f = fixture(t)
  const first = f.host.request({ operation: 'responses', thread_id: 'pinned', gateway_instructions: 'Gateway v1',
    body: { model: 'test', instructions: 'Caller read-only policy', input: [user('one')] } })
  await f.tick(); f.complete([]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  const previous = await first
  const second = f.host.request({ operation: 'responses', gateway_instructions: 'Gateway v2',
    body: { model: 'test', previous_response_id: previous.response_id, input: [user('two')] } })
  await f.tick(); f.complete([]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.equal(f.rpc.calls.filter(c => c.method === 'thread/start').length, 1)
  assert.equal([...f.host.sessions.values()][0].normalized.instructions, 'Caller read-only policy')
  assert.equal([...f.host.sessions.values()][0].normalized.gatewayInstructions, 'Gateway v1')
  const third = f.host.request({ operation: 'responses', thread_id: 'fresh', gateway_instructions: 'Gateway v2',
    body: { model: 'test', instructions: 'Caller policy', input: [user('new')] } })
  await f.tick()
  f.rpc.emit('notification', { method: 'rawResponse/completed', params: { threadId: 'th-2', turnId: 'turn', responseId: 'new-upstream', usage } })
  f.rpc.emit('notification', { method: 'turn/completed', params: { threadId: 'th-2', turn: { id: 'turn', status: 'completed' } } })
  await third
  assert.deepEqual(f.rpc.calls.filter(c => c.method === 'thread/start').map(c => c.params.developerInstructions),
    ['Caller read-only policy\n\nGateway v1', 'Caller policy\n\nGateway v2'])
})

test('system prompt updates cannot rebase a pending tool round or duplicate caller instructions', async t => {
  const f = fixture(t), tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', gateway_instructions: 'v1',
    body: { model: 'test', tools, instructions: 'read-only', input: [user('go')] } })
  await f.tick()
  f.complete([{ type: 'function_call', name: 'echo', call_id: 'a', arguments: '{}' }])
  const previous = await first
  const second = f.host.request({ operation: 'responses', gateway_instructions: 'v2',
    body: { model: 'test', previous_response_id: previous.response_id, input: [{ type: 'function_call_output', call_id: 'a', output: 'done' }] } })
  await f.tick()
  f.rpc.emit('request', { id: 'rpc-a', method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: 'a', tool: 'echo', arguments: {} } })
  await f.tick(); f.complete([]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.equal(f.rpc.calls.filter(c => c.method === 'thread/start').length, 1)
  assert.equal(f.rpc.calls.find(c => c.method === 'thread/start').params.developerInstructions, 'read-only\n\nv1')
  assert.equal(f.rpc.replies.length, 1)
  assert.equal(f.rpc.replies[0].id, 'rpc-a')
})

test('active long turns outlive the old three-minute deadline and still complete', async t => {
  const f = fixture(t, { requestIdleMs: 70, requestMs: undefined }), events = []
  assert.equal(f.host.requestMs, 30 * 60000)
  const pending = f.host.request({ operation: 'responses', body: { model: 'test', input: [user('go')] } }, { onEvent: e => events.push(e) })
  const checked = assert.doesNotReject(pending)
  await f.tick()
  for (let i = 0; i < 5; i++) {
    await new Promise(r => setTimeout(r, 25))
    f.notify('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'progress' })
  }
  f.complete([]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await checked
  assert.equal(events.at(-1).type, 'response.completed')
})

test('a silent native turn still times out and interrupts only its own turn', async t => {
  const f = fixture(t, { requestIdleMs: 30 })
  const pending = f.host.request({ operation: 'responses', body: { model: 'test', input: [user('go')] } })
  const checked = assert.rejects(pending, { code: 'codex_request_timeout', status: 504 })
  await new Promise(r => setTimeout(r, 80))
  await checked
  assert.equal(f.rpc.calls.filter(c => c.method === 'turn/interrupt').length, 1)
})

test('official contextWindowExceeded becomes a standard context length error', async t => {
  const f = fixture(t)
  const pending = f.host.request({ operation: 'responses', body: { model: 'test', input: [user('go')] } })
  const checked = assert.rejects(pending, { code: 'context_length_exceeded', status: 400, param: 'input' })
  await f.tick()
  f.notify('turn/completed', { turn: { id: 'turn', status: 'failed', error: { codexErrorInfo: 'contextWindowExceeded' } } })
  await checked
})

test('a fresh container compacts long replay in closed tool batches before starting the user turn', async t => {
  const f = fixture(t), events = []
  f.host.replayBudget = () => 180
  const tools = [{ type: 'function', name: 'echo', parameters: { type: 'object' } }]
  const call = { type: 'function_call', name: 'echo', call_id: 'one', arguments: '{}' }
  const output = { type: 'function_call_output', call_id: 'one', output: 'x'.repeat(480) }
  const history = [user('first task ' + 'a'.repeat(410)), call, output, user('latest task')]
  const pending = f.host.request({ operation: 'responses', thread_id: 'moved',
    body: { model: 'test', tools, input: history } }, { onEvent: e => events.push(e) })
  const checked = assert.doesNotReject(pending)
  await f.tick()
  assert.deepEqual(events, [])
  assert.deepEqual(f.rpc.calls.map(c => c.method),
    ['config/read', 'thread/start', 'thread/inject_items', 'thread/compact/start'])
  f.notify('turn/started', { turn: { id: 'compact' } })
  f.notify('rawResponseItem/completed', { turnId: 'compact', item: { type: 'compaction', encrypted_content: 'internal' } })
  f.notify('rawResponse/completed', { turnId: 'compact', responseId: 'compacted', usage })
  f.notify('item/completed', { turnId: 'compact', item: { type: 'contextCompaction' } })
  await f.tick()
  assert.equal(f.rpc.calls.at(-1).method, 'thread/compact/start', 'wait for the compact turn to end')
  f.notify('turn/completed', { turnId: 'compact', turn: { id: 'compact', status: 'completed' } })
  await f.tick()
  const batches = f.rpc.calls.filter(c => c.method === 'thread/inject_items').map(c => c.params.items)
  assert.deepEqual(batches.map(batch => batch.map(item => item.type)), [['message'], ['function_call', 'function_call_output']])
  assert.equal(f.rpc.calls.at(-1).params.input[0].text, 'latest task')
  f.complete([])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await checked
  assert.deepEqual(events.map(e => e.type), ['response.created', 'response.completed'])
  assert.equal(events.at(-1).response.usage.total_tokens, 2 * usage.totalTokens)
  assert.deepEqual([...f.host.sessions.values()][0].history, history)
})

test('a compaction that installs no replacement does not replay more history or start inference', async t => {
  const f = fixture(t), events = []
  f.host.replayBudget = () => 100
  const pending = f.host.request({ operation: 'responses', body: {
    model: 'test', input: [user('a'.repeat(300)), user('b'.repeat(300)), user('continue')],
  } }, { onEvent: e => events.push(e) })
  const checked = assert.rejects(pending, { code: 'codex_compaction_incomplete' })
  await f.tick()
  f.notify('turn/started', { turn: { id: 'compact' } })
  f.notify('turn/completed', { turnId: 'compact', turn: { id: 'compact', status: 'completed' } })
  await checked
  assert.deepEqual(events, [])
  assert.equal(f.rpc.calls.filter(c => c.method === 'thread/inject_items').length, 1)
  assert.equal(f.rpc.calls.some(c => c.method === 'turn/start'), false)
})

test('cyberPolicy is returned as a request policy error rather than a gateway outage', async t => {
  const f = fixture(t)
  const pending = f.host.request({ operation: 'responses', body: { model: 'test', input: [user('go')] } })
  const checked = assert.rejects(pending, { code: 'content_policy_violation', status: 400, failure_kind: 'content_policy' })
  await f.tick()
  f.notify('turn/completed', { turn: { id: 'turn', status: 'failed', error: { codexErrorInfo: 'cyberPolicy' } } })
  await checked
})

test('progress never extends the hard request deadline', async t => {
  const f = fixture(t, { requestMs: 75, requestIdleMs: 200 })
  const pending = f.host.request({ operation: 'responses', body: { model: 'test', input: [user('go')] } })
  const checked = assert.rejects(pending, { code: 'codex_request_timeout' })
  await f.tick()
  const progress = setInterval(() => f.notify('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'progress' }), 15)
  try { await checked } finally { clearInterval(progress) }
})

test('notifications from a stale turn cannot extend the active turn idle deadline', async t => {
  const f = fixture(t, { requestIdleMs: 35 })
  const pending = f.host.request({ operation: 'responses', body: { model: 'test', input: [user('go')] } })
  const checked = assert.rejects(pending, { code: 'codex_request_timeout' })
  await f.tick()
  const progress = setInterval(() => f.notify('item/reasoning/summaryTextDelta', { turnId: 'stale', itemId: 'r', summaryIndex: 0, delta: 'old progress' }), 10)
  try { await checked } finally { clearInterval(progress) }
})
test('delayed history injection notifications cannot become new output or pending tools', async t => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const history = [user('old task'),
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'old progress' }], phase: 'commentary' },
    { type: 'reasoning', id: 'old-reasoning', encrypted_content: 'opaque', summary: [] },
    { type: 'function_call', name: 'echo', call_id: 'old-call', arguments: '{}' },
    { type: 'function_call_output', call_id: 'old-call', output: 'already executed' }, user('continue')]
  const original = f.rpc.call.bind(f.rpc)
  f.rpc.call = async (method, params) => {
    if (method === 'turn/start') {
      // Injection has returned, but the official notification queue is still draining.
      for (const item of history.slice(1, 4)) f.notify('rawResponseItem/completed', { turnId: 'inject-history', item })
    }
    return original(method, params)
  }
  const response = f.host.request({ operation: 'responses', body: { model: 'test', input: history, tools } }, { onEvent: e => events.push(e) })
  await f.tick()
  // Injection notifications may also arrive after the real turn/started.
  f.notify('rawResponseItem/completed', { turnId: 'inject-history', item: history[1] })
  const answer = { id: 'fresh', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'new answer' }] }
  f.complete([answer]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await response
  assert.deepEqual(events.at(-1).response.output, [answer])
  assert.deepEqual([...f.host.sessions.values()][0].history, [...history, answer])
  assert.equal([...f.host.sessions.values()][0].expected.size, 0)
  assert.equal(f.rpc.replies.length, 0)
})

test('completed item and usage identities are delivered once across tool response segments', async t => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const message = { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'progress' }] }
  const reasoning = { id: 'r', type: 'reasoning', encrypted_content: 'opaque', summary: [] }
  const first = f.host.request({ operation: 'responses', body: { model: 'test', tools, input: [user('go')] } }, { onEvent: e => events.push(e) })
  await f.tick()
  f.complete([message, message, reasoning, reasoning, { type: 'function_call', name: 'echo', call_id: 'a', arguments: '{}' }])
  const previous = await first
  const initial = events.at(-1).response
  // Late duplicates are not new carried output/usage for the next HTTP request.
  f.notify('rawResponseItem/completed', { item: message })
  f.notify('rawResponse/completed', { responseId: 'upstream', usage })
  f.rpc.emit('request', { id: 'rpc-a', method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: 'a', tool: 'echo', arguments: {} } })
  const second = f.host.request({ operation: 'responses', body: { model: 'test', tools, previous_response_id: previous.response_id,
    input: [{ type: 'function_call_output', call_id: 'a', output: 'done' }] } }, { onEvent: e => events.push(e) })
  await f.tick()
  f.notify('rawResponseItem/completed', { item: reasoning })
  // Equal text with a distinct official item ID must remain visible.
  const fresh = { ...message, id: 'm-new' }
  f.complete([fresh]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.deepEqual(initial.output.map(i => i.id || i.call_id), ['m', 'r', 'a'])
  assert.deepEqual(events.at(-1).response.output, [fresh])
  assert.equal(events.at(-1).response.usage.total_tokens, usage.totalTokens)
})

test('completion from another official turn cannot fail the active request', async t => {
  const f = fixture(t), events = []
  const response = f.host.request({ operation: 'responses', body: { model: 'test', input: [user('go')] } }, { onEvent: e => events.push(e) })
  void response.catch(() => {})
  await f.tick()
  f.rpc.emit('notification', { method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'old-turn', status: 'failed', error: { codexErrorInfo: 'other' } } } })
  f.complete([{ id: 'fresh', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await response
  assert.equal(events.at(-1).response.output[0].id, 'fresh')
})
test('official owns history; opaque reasoning and exact per-response usage reach the API', async (t) => {
  const f = fixture(t), events = []
  const history = [user('old'), { type: 'reasoning', encrypted_content: 'opaque', summary: [] }, user('new')]
  const response = f.host.request({ operation: 'responses', thread_id: 's', caller_scope: 'a', body: { model: 'test', input: history } },
    { onEvent: (event) => events.push(event) })
  await f.tick()
  const started = f.rpc.calls.find((c) => c.method === 'thread/start').params
  assert.deepEqual(started.environments, []); assert.equal(started.approvalPolicy, 'never')
  assert.equal(started.threadSource, 'user')
  assert.equal(f.rpc.calls.find((c) => c.method === 'turn/start').params.turnTrigger, 'user')
  assert.deepEqual(f.rpc.calls.find((c) => c.method === 'turn/start').params.sandboxPolicy,
    { type: 'externalSandbox', networkAccess: 'enabled' }, 'caller tools use their external executor permissions')
  assert.equal(started.baseInstructions, undefined)
  assert.deepEqual(f.rpc.calls.find((c) => c.method === 'thread/inject_items').params.items, history.slice(0, 2))
  f.notify('item/agentMessage/delta', { itemId: 'm1', delta: 'hello' })
  f.notify('rawResponseItem/completed', { item: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'private instructions' }] } })
  f.complete([{ id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  const done = await response
  const last = events.at(-1).response
  assert.equal(done.response_id, last.id); assert.equal(last.upstream_response_id, 'upstream')
  assert.equal(last.usage.input_tokens, 5); assert.equal(last.usage.input_tokens_details.cached_tokens, 2)
  assert.equal(last.output.length, 1, 'official input and instruction notifications are not API output')
  assert.equal(events.some((e) => e.type === 'response.output_text.delta'), true)
  await assert.rejects(f.host.request({ operation: 'responses', caller_scope: 'b', body: { model: 'test', input: [user('next')], previous_response_id: last.id } }), { code: 'codex_session_missing' })
})
test('parallel tool outputs wait for late RPC calls; a bad batch sends no partial replies', async (t) => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', thread_id: 's', body: { model: 'test', input: [user('go')], tools } }, { onEvent: (e) => events.push(e) })
  await f.tick()
  f.complete(['a', 'b'].map((id) => ({ type: 'function_call', name: 'echo', call_id: id, arguments: '{}' })))
  const { response_id: id } = await first
  await assert.rejects(f.host.request({ operation: 'responses', body: { model: 'test', tools, previous_response_id: id,
    input: [{ type: 'function_call_output', call_id: 'a', output: 'ok' }] } }), { code: 'codex_tool_outputs_required' })
  assert.equal(f.rpc.replies.length, 0)
  const second = f.host.request({ operation: 'responses', body: { model: 'test', tools, previous_response_id: id,
    input: ['a', 'b'].map((call_id) => ({ type: 'function_call_output', call_id, output: 'ok' })) } }, { onEvent: (e) => events.push(e) })
  await f.tick(); assert.equal(f.rpc.replies.length, 0)
  for (const id of ['a', 'b']) f.rpc.emit('request', { id, method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: id, tool: 'echo', arguments: {} } })
  await f.tick(); assert.equal(f.rpc.replies.length, 2)
  f.complete([{ type: 'message', id: 'm2', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.equal(f.rpc.calls.filter((c) => c.method === 'turn/start').length, 1, 'tool outputs resume the same official turn')
  assert.deepEqual(f.rpc.replies[0].result, { contentItems: [{ type: 'inputText', text: 'ok' }], success: true })
})

test('a whole output batch can resume official tools dispatched sequentially in a different order', async (t) => {
  const f = fixture(t), events = [], tools = [{ type: 'namespace', name: 'mcp__cua_repl',
    tools: [{ type: 'function', name: 'js', parameters: { type: 'object', properties: {} } }] }]
  f.host.toolWaitMs = 100
  const first = f.host.request({ operation: 'responses', thread_id: 'sequential', body: { model: 'test', tools,
    input: [user('go')] } }, { onEvent: (event) => events.push(event) })
  await f.tick()
  const namespace = f.rpc.calls.find((c) => c.method === 'thread/start').params.dynamicTools[0].name
  f.complete(['a', 'b'].map((call_id) => ({ type: 'function_call', namespace, name: 'js', call_id, arguments: '{}' })))
  const { response_id } = await first
  assert.ok(events.at(-1).response.output.every((item) => item.namespace === 'mcp__cua_repl'))
  const dispatch = (id) => f.rpc.emit('request', { id: `rpc-${id}`, method: 'item/tool/call', params: {
    threadId: 'th-1', turnId: 'turn', callId: id, namespace, tool: 'js', arguments: {},
  } })
  const reply = f.rpc.reply.bind(f.rpc)
  f.rpc.reply = async (id, result) => { await reply(id, result); if (id === 'rpc-a') dispatch('b') }
  dispatch('a')
  const second = f.host.request({ operation: 'responses', body: { model: 'test', tools, previous_response_id: response_id,
    input: ['b', 'a'].map((call_id) => ({ type: 'function_call_output', call_id, output: `result-${call_id}` })) } },
  { onEvent: (event) => events.push(event) })
  for (let i = 0; i < 5; i++) await f.tick()
  assert.deepEqual(f.rpc.replies.map((r) => r.id), ['rpc-a', 'rpc-b'])
  f.complete([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.equal(f.rpc.calls.filter((c) => c.method === 'turn/start').length, 1)
})

test('repeated top-level and historical tool blocks reuse the same session and preserve tool replies', async (t) => {
  const f = fixture(t), events = []
  const declaration = { type: 'namespace', name: 'mcp__client', tools: [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }] }
  const block = { type: 'additional_tools', tools: [declaration] }
  const first = f.host.request({ operation: 'responses', thread_id: 'duplicates', body: { model: 'test', tools: [declaration],
    input: [block, user('go'), structuredClone(block), user('call')] } }, { onEvent: (event) => events.push(event) })
  await f.tick()
  const started = f.rpc.calls.find((c) => c.method === 'thread/start').params
  assert.equal(started.dynamicTools.length, 1); assert.equal(started.dynamicTools[0].tools.length, 1)
  assert.deepEqual(f.rpc.calls.find((c) => c.method === 'thread/inject_items').params.items, [user('go')])
  const namespace = started.dynamicTools[0].name
  f.complete([{ type: 'function_call', namespace, name: 'echo', call_id: 'dup-call', arguments: '{}' }])
  const { response_id } = await first
  f.rpc.emit('request', { id: 'dup-rpc', method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: 'dup-call', namespace, tool: 'echo', arguments: {} } })
  const second = f.host.request({ operation: 'responses', body: { model: 'test', tools: [declaration, structuredClone(declaration)],
    previous_response_id: response_id, input: [block, { type: 'function_call_output', call_id: 'dup-call', output: 'ok' }] } },
  { onEvent: (event) => events.push(event) })
  await f.tick()
  assert.equal(f.rpc.replies[0].id, 'dup-rpc')
  f.complete([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.equal(f.rpc.calls.filter((c) => c.method === 'thread/start').length, 1)
  assert.equal(f.rpc.calls.filter((c) => c.method === 'turn/start').length, 1)
})

test('a later tool definition rebuilds an idle official thread from full client history', async (t) => {
  const f = fixture(t), events = []
  const before = { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'wait', description: 'version one' }] }
  const after = { ...before, tools: [{ ...before.tools[0], description: 'version two', parameters: { type: 'object', properties: { ids: { type: 'array' } } } }] }
  const first = f.host.request({ operation: 'responses', thread_id: 'revisions', body: { model: 'test', tools: [before], input: [user('first')] } },
    { onEvent: (event) => events.push(event) })
  await f.tick()
  const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer one' }] }
  f.complete([answer]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }); await first
  const second = f.host.request({ operation: 'responses', thread_id: 'revisions', body: { model: 'test', input: [
    { type: 'additional_tools', tools: [before] }, user('first'), answer,
    { type: 'additional_tools', tools: [after] }, user('second'),
  ] } }, { onEvent: (event) => events.push(event) })
  await f.tick()
  const starts = f.rpc.calls.filter((c) => c.method === 'thread/start')
  assert.equal(starts.length, 2)
  assert.equal(starts[1].params.dynamicTools[0].tools[0].description, 'version two')
  assert.deepEqual(f.rpc.calls.find((c) => c.method === 'thread/inject_items').params.items, [user('first'), answer])
  const notify = (method, params) => f.rpc.emit('notification', { method, params: { threadId: 'th-2', turnId: 'turn', ...params } })
  notify('rawResponseItem/completed', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer two' }] } })
  notify('rawResponse/completed', { responseId: 'upstream-two', usage })
  notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.equal(f.host.sessions.size, 1)
})

test('tool definition revisions during result submission finish the original pending turn first', async (t) => {
  const f = fixture(t), events = []
  const before = [{ type: 'function', name: 'mcp__echo', description: 'old' }]
  const after = [{ type: 'function', name: 'mcp__echo', description: 'new' }]
  const first = f.host.request({ operation: 'responses', thread_id: 'pending-revision', body: { model: 'test', tools: before, input: [user('call')] } },
    { onEvent: (e) => events.push(e) })
  await f.tick()
  const officialName = f.rpc.calls.find((c) => c.method === 'thread/start').params.dynamicTools[0].name
  f.complete([{ type: 'function_call', name: officialName, call_id: 'pending-call', arguments: '{}' }])
  const { response_id } = await first
  f.rpc.emit('request', { id: 'pending-rpc', method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: 'pending-call', tool: officialName, arguments: {} } })
  const second = f.host.request({ operation: 'responses', body: { model: 'test', tools: after, previous_response_id: response_id,
    input: [{ type: 'function_call_output', call_id: 'pending-call', output: 'ok' }] } }, { onEvent: (e) => events.push(e) })
  await f.tick(); assert.equal(f.rpc.replies[0].id, 'pending-rpc')
  f.complete([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }); await second
  assert.equal(f.rpc.calls.filter((c) => c.method === 'thread/start').length, 1)
  assert.equal([...f.host.sessions.values()][0].normalized.tools.specs[0].description, 'old')
})
test('cancellation interrupts the official turn and refuses guessed retry or local tool approval', async (t) => {
  const f = fixture(t), ac = new AbortController()
  const promise = f.host.request({ operation: 'responses', thread_id: 's', body: { model: 'test', input: [user('go')] } }, { signal: ac.signal })
  await f.tick()
  f.rpc.emit('request', { id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1' } })
  ac.abort(); await assert.rejects(promise, { name: 'AbortError' })
  assert.equal(f.rpc.replies[0].rejected, true)
  assert.equal(f.rpc.calls.some((c) => c.method === 'turn/interrupt'), true)
  await assert.rejects(f.host.request({ operation: 'responses', thread_id: 's', body: { model: 'test', input: [user('go')] } }), { name: 'AbortError' })
})
test('explicit quota read publishes fresh data from the official client', async (t) => {
  const samples = []
  const f = fixture(t, { publishAccountSnapshot: (sample) => samples.push(sample) })
  const result = await f.host.request({ operation: 'quota_read' })
  assert.equal(f.rpc.calls.at(-1).method, 'account/rateLimits/read')
  assert.equal(result.rate_limits[0].primary.used_percent, 41)
  assert.equal(result.reset_credits.available_count, 1)
  assert.equal(samples.at(-1), result)
})

test('explicit idempotent reset uses official RPC; unsupported auxiliary has no fallback', async (t) => {
  const f = fixture(t)
  const result = await f.host.request({ operation: 'credits_consume', idempotency_key: 'same', credit_id: 'credit' })
  assert.equal(result.code, 'already_redeemed')
  assert.deepEqual(f.rpc.calls.at(-1).params, { idempotencyKey: 'same', creditId: 'credit' })
  await assert.rejects(f.host.request({ operation: 'auxiliary' }), { status: 501 })
})

test('cached official account after failed refresh never reports a successful rotation', async (t) => {
  const f = fixture(t)
  f.host.refreshStamp = () => '2026-11-04T10:00:00Z'
  f.rpc.call = async () => ({ account: { type: 'chatgpt', email: 'fake@invalid.test' } })
  await assert.rejects(f.host.request({ operation: 'auth_refresh' }), { code: 'auth_refresh_unconfirmed' })
  let reads = 0
  f.host.refreshStamp = () => ++reads === 1 ? 'old' : 'new'
  assert.deepEqual(await f.host.request({ operation: 'auth_refresh' }), { refreshed: true })
})

test('model-selected code mode forwards nested tools and queued parallel calls without waiting for another inference', async (t) => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', thread_id: 'nested', body: { model: 'test', tools, input: [user('go')] } }, { onEvent: (e) => events.push(e) })
  await f.tick()
  f.complete([{ type: 'custom_tool_call', name: 'exec', id: 'internal', call_id: 'exec', input: 'await tools.echo({})' }])
  const invoke = (id) => f.rpc.emit('request', { id, method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: id, tool: 'echo', arguments: {} } })
  invoke('nested-a'); invoke('nested-b')
  const a = await first
  assert.deepEqual(events.at(-1).response.output.map((item) => item.call_id), ['nested-a'])
  assert.equal(events.at(-1).response.usage.input_tokens, 5)
  const next = (previous, call_id) => f.host.request({ operation: 'responses', body: { model: 'test', tools,
    previous_response_id: previous, input: [{ type: 'function_call_output', call_id, output: 'ok' }] } }, { onEvent: (e) => events.push(e) })
  const b = await next(a.response_id, 'nested-a')
  assert.equal(events.at(-1).response.output[0].call_id, 'nested-b')
  assert.equal(events.at(-1).response.usage.total_tokens, 0, 'do not bill the same upstream response twice')
  const final = next(b.response_id, 'nested-b'); await f.tick()
  f.complete([{ type: 'message', id: 'final', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }); await final
  assert.equal(f.rpc.calls.filter((c) => c.method === 'turn/start').length, 1)
  assert.deepEqual(f.rpc.replies.map((r) => r.id), ['nested-a', 'nested-b'])
})

test('usage and visible output produced while waiting for a caller are carried forward once', async (t) => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', body: { model: 'test', tools, input: [user('go')] } }, { onEvent: (e) => events.push(e) })
  await f.tick()
  f.complete([{ type: 'function_call', call_id: 'a', name: 'echo', arguments: '{}' }]); const { response_id } = await first
  f.notify('rawResponseItem/completed', { item: { type: 'reasoning', id: 'background', summary: [], encrypted_content: 'opaque' } })
  f.notify('rawResponse/completed', { responseId: 'background-response', usage })
  f.rpc.emit('request', { id: 'a', method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: 'a', tool: 'echo', arguments: {} } })
  const final = f.host.request({ operation: 'responses', body: { model: 'test', tools, previous_response_id: response_id,
    input: [{ type: 'function_call_output', call_id: 'a', output: 'ok' }] } }, { onEvent: (e) => events.push(e) })
  await f.tick(); f.complete([{ type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'ok' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }); await final
  assert.equal(events.at(-1).response.usage.input_tokens, 10)
  assert.equal(events.at(-1).response.output[0].encrypted_content, 'opaque')
})

test('official internal tool outputs stay inside the official turn and never enter caller output or history', async (t) => {
  const f = fixture(t), events = []
  const first = f.host.request({ operation: 'responses', thread_id: 'private-outputs', body: { model: 'test', input: [user('go')] } }, { onEvent: (e) => events.push(e) })
  await f.tick()
  f.complete([{ type: 'custom_tool_call_output', call_id: 'internal-exec', output: 'internal only' },
    { type: 'function_call_output', call_id: 'internal-plan', output: 'internal only' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'visible' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }); await first
  assert.deepEqual(events.at(-1).response.output.map((x) => x.type), ['message'])
  assert.ok([...f.host.sessions.values()][0].history.every((x) => !x.type.endsWith('_output')))
})

test('changed full history creates a clean scoped thread instead of poisoning the session cache', async (t) => {
  const f = fixture(t), events = []
  const first = f.host.request({ operation: 'responses', thread_id: 'edited', caller_scope: 'tenant-a', body: { model: 'test', input: [user('old')] } }, { onEvent: (e) => events.push(e) })
  await f.tick(); f.complete([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'old answer' }] }])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }); const old = await first
  const second = f.host.request({ operation: 'responses', thread_id: 'edited', caller_scope: 'tenant-a', body: { model: 'test', input: [user('edited context'), user('new question')] } }, { onEvent: (e) => events.push(e) })
  await f.tick()
  assert.equal(f.rpc.calls.filter((c) => c.method === 'thread/start').length, 2)
  assert.deepEqual(f.rpc.calls.find((c) => c.method === 'thread/inject_items').params.items, [user('edited context')])
  for (const [method, params] of [['rawResponseItem/completed', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'new answer' }] } }],
    ['rawResponse/completed', { responseId: 'new', usage }], ['turn/completed', { turn: { id: 'turn', status: 'completed' } }]])
    f.rpc.emit('notification', { method, params: { threadId: 'th-2', turnId: 'turn', ...params } })
  await second
  assert.equal(f.host.sessions.size, 1); assert.equal(f.host.responses.size, 1); assert.equal(f.host.byThread.size, 1)
  await assert.rejects(f.host.request({ operation: 'responses', caller_scope: 'tenant-a', body: { model: 'test', previous_response_id: old.response_id, input: [user('old id')] } }), { code: 'codex_session_missing' })
})

test('same session keys isolate tenants and idle eviction releases all response mappings and bytes', async (t) => {
  const f = fixture(t)
  const finish = (threadId) => {
    for (const [method, params] of [['rawResponseItem/completed', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: threadId }] } }],
      ['rawResponse/completed', { responseId: threadId, usage }], ['turn/completed', { turn: { id: 'turn', status: 'completed' } }]])
      f.rpc.emit('notification', { method, params: { threadId, turnId: 'turn', ...params } })
  }
  const a = f.host.request({ operation: 'responses', thread_id: 'shared', caller_scope: 'tenant-a', body: { model: 'test', input: [user('private a')] } })
  const b = f.host.request({ operation: 'responses', thread_id: 'shared', caller_scope: 'tenant-b', body: { model: 'test', input: [user('private b')] } })
  await f.tick(); finish('th-1'); finish('th-2'); await Promise.all([a,b])
  assert.equal(f.host.sessions.size, 2)
  for (const session of [...f.host.sessions.values()]) { f.host.removeSession(session); f.host.removeSession(session) }
  assert.equal(f.host.historyBytes, 0); assert.equal(f.host.responses.size, 0); assert.equal(f.host.byThread.size, 0)
})

test('idle sessions expire without retaining response IDs or history allocations', async (t) => {
  const f = fixture(t); f.host.sessionIdleMs = 15
  const first = f.host.request({ operation: 'responses', thread_id: 'expiring', body: { model: 'test', input: [user('go')] } })
  await f.tick(); f.complete([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }]);f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } });await first
  await new Promise((resolve) => setTimeout(resolve, 35))
  assert.equal(f.host.sessions.size, 0); assert.equal(f.host.responses.size, 0); assert.equal(f.host.historyBytes, 0)
})

test('delta continuation preserves caller permission instructions and external executor policy on every user turn', async (t) => {
  const f = fixture(t), events = []
  const tools = [{ type: 'function', name: 'echo' }]
  const instructions = 'Caller filesystem is read-only. Do not write files without caller authorization.'
  const first = f.host.request({ operation: 'responses', thread_id: 'inherit', caller_scope: 'tenant-a', body: {
    model: 'test', instructions, tools, input: [user('first')] } }, { onEvent: (e) => events.push(e) })
  await f.tick(); f.complete([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }); const previous = await first
  const second = f.host.request({ operation: 'responses', caller_scope: 'tenant-a', body: { model: 'test', previous_response_id: previous.response_id, input: [user('next')] } }, { onEvent: (e) => events.push(e) })
  await f.tick()
  assert.equal(f.rpc.calls.filter((c) => c.method === 'thread/start').length, 1)
  const session = [...f.host.sessions.values()][0]
  assert.equal(session.normalized.instructions, instructions); assert.equal(session.normalized.tools.specs[0].name, 'echo')
  assert.equal(f.rpc.calls.find(c => c.method === 'thread/start').params.developerInstructions, instructions)
  const turns = f.rpc.calls.filter(c => c.method === 'turn/start')
  assert.equal(turns.length, 2)
  for (const turn of turns) assert.deepEqual(turn.params.sandboxPolicy, { type: 'externalSandbox', networkAccess: 'enabled' })
  f.complete([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'next answer' }] }]);f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } });await second
})

test('failed idle session retries with explicit full history create one new thread without leaked mappings', async (t) => {
  const f = fixture(t)
  const first = f.host.request({ operation: 'responses', thread_id: 'retry-failed', body: { model: 'test', input: [user('retry')] } })
  const rejected = assert.rejects(first, { code: 'codex_turn_failed' })
  await f.tick();f.notify('turn/completed', { turn: { id: 'turn', status: 'failed', error: { codexErrorInfo: 'serverError' } } });await rejected
  const second = f.host.request({ operation: 'responses', thread_id: 'retry-failed', body: { model: 'test', input: [user('retry')] } })
  await f.tick();assert.equal(f.rpc.calls.filter((c) => c.method === 'thread/start').length, 2)
  const send = (method,params) => f.rpc.emit('notification',{method,params:{threadId:'th-2',turnId:'turn',...params}})
  send('rawResponseItem/completed',{item:{type:'message',role:'assistant',content:[{type:'output_text',text:'recovered'}]}})
  send('rawResponse/completed',{responseId:'recovered',usage});send('turn/completed',{turn:{id:'turn',status:'completed'}});await second
  assert.equal(f.host.sessions.size,1);assert.equal(f.host.byThread.size,1);assert.equal(f.host.responses.size,1)
})

test('expired pending tools interrupt once and release their maps when official completion arrives', async (t) => {
  const f=fixture(t);f.host.toolIdleMs=15
  const first=f.host.request({operation:'responses',thread_id:'expiry',body:{model:'test',tools:[{type:'function',name:'echo'}],input:[user('go')]}})
  await f.tick();f.complete([{type:'function_call',name:'echo',call_id:'late',arguments:'{}'}]);const result=await first
  await new Promise((resolve)=>setTimeout(resolve,35))
  assert.equal(f.rpc.calls.filter(c=>c.method==='turn/interrupt').length,1)
  f.notify('turn/completed',{turn:{id:'turn',status:'interrupted'}})
  assert.equal(f.host.sessions.size,0);assert.equal(f.host.byThread.size,0);assert.equal(f.host.responses.size,0);assert.equal(f.host.historyBytes,0)
  f.rpc.emit('request',{id:'late-rpc',method:'item/tool/call',params:{threadId:'th-1',turnId:'turn',callId:'late',tool:'echo',arguments:{}}})
  await f.tick();assert.equal(f.rpc.replies.at(-1).rejected,true)
  await assert.rejects(f.host.request({operation:'responses',body:{model:'test',previous_response_id:result.response_id,input:[user('late')]}}),{code:'codex_session_missing'})
})

test('an expired tool session releases capacity even when the official turn never sends completion', async (t) => {
  const { host, rpc, tick, complete, notify } = fixture(t, {
    toolIdleMs: 15, cleanupGraceMs: 15,
  })
  const body = { model: 'test', tools: [{ type: 'function', name: 'echo' }], input: [user('go')] }
  const first = host.request({ operation: 'responses', thread_id: 'expired', body })
  await tick()
  rpc.emit('request', {
    id: 'stale-tool', method: 'item/tool/call',
    params: { threadId: 'th-1', turnId: 'turn', callId: 'stale', tool: 'echo', arguments: {} },
  })
  complete([{ type: 'function_call', name: 'echo', call_id: 'stale', arguments: '{}' }])
  const previous = await first
  await new Promise((resolve) => setTimeout(resolve, 75))
  assert.equal(rpc.calls.filter((call) => call.method === 'turn/interrupt').length, 1)
  assert.equal(host.sessions.size, 0)
  assert.equal(host.byThread.size, 0)
  assert.equal(host.responses.size, 0)
  assert.equal(host.historyBytes, 0)
  assert.deepEqual(rpc.replies, [{ id: 'stale-tool', rejected: true }])
  assert.ok(rpc.calls.some((call) => call.method === 'thread/unsubscribe' && call.params.threadId === 'th-1'))
  await assert.rejects(host.request({
    operation: 'responses', body: { ...body, previous_response_id: previous.response_id },
  }), { code: 'codex_session_missing' })

  const next = host.request({ operation: 'responses', thread_id: 'expired', body })
  void next.catch(() => {})
  await tick()
  notify('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
  assert.equal(host.sessions.size, 1)
  notify('rawResponse/completed', { threadId: 'th-2', responseId: 'next', usage })
  notify('turn/completed', { threadId: 'th-2', turn: { id: 'turn', status: 'completed' } })
  await next
})

test('an expired tool response on an already ended turn is released without an interrupt', async (t) => {
  const { host, rpc, tick, complete, notify } = fixture(t, { toolIdleMs: 15 })
  const body = { model: 'test', tools: [{ type: 'function', name: 'echo' }], input: [user('go')] }
  const first = host.request({ operation: 'responses', thread_id: 'ended', body })
  await tick()
  complete([{ type: 'function_call', name: 'echo', call_id: 'ended-tool', arguments: '{}' }])
  notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await first
  assert.equal(host.sessions.size, 1)
  await new Promise((resolve) => setTimeout(resolve, 75))
  assert.equal(host.sessions.size, 0)
  assert.ok(!rpc.calls.some((call) => call.method === 'turn/interrupt'))
})

test('64 waiting tool sessions allow a fresh request and the oldest session can still continue', async (t) => {
  const { host, rpc, tick, notify } = fixture(t)
  const body = { model: 'test', tools: [{ type: 'function', name: 'echo' }], input: [user('go')] }
  const count = 64
  let firstResponseId
  for (let i = 1; i <= count; i++) {
    const request = host.request({ operation: 'responses', thread_id: 'caller-' + i, body })
    await tick()
    notify('rawResponseItem/completed', {
      threadId: 'th-' + i,
      item: { type: 'function_call', name: 'echo', call_id: 'tool-' + i, arguments: '{}' },
    })
    notify('rawResponse/completed', { threadId: 'th-' + i, responseId: 'upstream-' + i, usage })
    const response = await request
    if (i === 1) firstResponseId = response.response_id
  }

  const next = host.request({ operation: 'responses', thread_id: 'new-caller', body })
  void next.catch(() => {})
  await tick()
  notify('rawResponse/completed', { threadId: 'th-' + (count + 1), responseId: 'new-upstream', usage })
  notify('turn/completed', { threadId: 'th-' + (count + 1), turn: { id: 'turn', status: 'completed' } })
  await next
  assert.equal(host.sessions.size, count + 1)
  assert.equal([...host.sessions.values()].filter((session) => session.expected.size === 1).length, count)

  const continuation = host.request({ operation: 'responses', body: {
    model: 'test',
    previous_response_id: firstResponseId,
    input: [{ type: 'function_call_output', call_id: 'tool-1', output: 'done' }],
  } })
  void continuation.catch(() => {})
  await tick()
  rpc.emit('request', { id: 'tool-one', method: 'item/tool/call',
    params: { threadId: 'th-1', turnId: 'turn', callId: 'tool-1', tool: 'echo', arguments: {} } })
  await tick()
  assert.equal(rpc.replies.at(-1)?.id, 'tool-one')
  notify('rawResponse/completed', { responseId: 'continued-upstream', usage })
  notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await continuation
  assert.equal(rpc.calls.filter((call) => call.method === 'thread/start').length, count + 1)
  assert.ok(!rpc.calls.some((call) => call.method === 'turn/interrupt'))
  assert.equal(host.activeCount, 0)
})

test('history capacity rejection releases a newly created thread without leaking allocations', async (t) => {
  const f=fixture(t);f.host.maxHistoryBytes=50
  await assert.rejects(f.host.request({operation:'responses',thread_id:'oversize',body:{model:'test',input:[user('x'.repeat(200))]}}),{code:'codex_history_capacity'})
  assert.equal(f.host.sessions.size,0);assert.equal(f.host.historyBytes,0);assert.equal(f.host.responses.size,0);assert.equal(f.host.byThread.size,0)
  assert.equal(f.host.activeCount,0)
})

test('full-history continuation can omit unchanged tools/instructions while an explicit empty list still clears tools', async (t) => {
  const f=fixture(t),events=[]
  const tools=[{type:'function',name:'echo'}],answer={type:'message',role:'assistant',content:[{type:'output_text',text:'one'}]}
  const first=f.host.request({operation:'responses',thread_id:'full-inherit',body:{model:'test',instructions:'keep',tools,input:[user('one')]}},{onEvent:e=>events.push(e)})
  await f.tick();f.complete([answer]);f.notify('turn/completed',{turn:{id:'turn',status:'completed'}});await first
  const second=f.host.request({operation:'responses',thread_id:'full-inherit',body:{model:'test',input:[user('one'),answer,user('two')]}},{onEvent:e=>events.push(e)})
  await f.tick();assert.equal(f.rpc.calls.filter(c=>c.method==='thread/start').length,1)
  assert.equal([...f.host.sessions.values()][0].normalized.instructions,'keep')
  f.complete([{...answer,content:[{type:'output_text',text:'two'}]}]);f.notify('turn/completed',{turn:{id:'turn',status:'completed'}});const result=await second
  const third=f.host.request({operation:'responses',body:{model:'test',previous_response_id:result.response_id,tools:[],input:[user('three')]}},{onEvent:e=>events.push(e)})
  await f.tick();const starts=f.rpc.calls.filter(c=>c.method==='thread/start');assert.equal(starts.length,2);assert.deepEqual(starts[1].params.dynamicTools,[])
  for(const [method,params] of [['rawResponseItem/completed',{item:answer}],['rawResponse/completed',{responseId:'three',usage}],['turn/completed',{turn:{id:'turn',status:'completed'}}]])f.rpc.emit('notification',{method,params:{threadId:'th-2',turnId:'turn',...params}})
  await third
})

test('restored tool results with trailing developer context continue without inventing a user message', async (t) => {
  const f=fixture(t),events=[]
  const items=[user('original task'),{type:'custom_tool_call',namespace:'functions',name:'retired',call_id:'restored',input:'raw code'},
    {type:'custom_tool_call_output',call_id:'restored',output:'tool result'},
    {type:'message',role:'developer',content:[{type:'input_text',text:'new context'}]}]
  const request=f.host.request({operation:'responses',thread_id:'restored-tail',body:{model:'test',input:items}},{onEvent:e=>events.push(e)})
  await f.tick()
  assert.deepEqual(f.rpc.calls.find(c=>c.method==='thread/inject_items').params.items,items)
  assert.deepEqual(f.rpc.calls.find(c=>c.method==='turn/start').params.input,[])
  f.complete([{type:'message',role:'assistant',content:[{type:'output_text',text:'continued'}]}]);f.notify('turn/completed',{turn:{id:'turn',status:'completed'}});await request
})

async function pendingContext(t, ids = ['a']) {
  const f = fixture(t)
  f.rpc.start = async () => ({ userAgent: 'Codex-VMapi/0.177.3 (Linux) unknown (Codex-VMapi; 1.0.0)' })
  const tools = [{ type: 'function', name: 'echo' }]
  const request = (input, extra = {}, options) => f.host.request({ operation: 'responses', thread_id: 'context',
    body: { model: 'test', tools, input, ...extra } }, options)
  const first = request([user('task')])
  await f.tick()
  const calls = ids.map(call_id => ({ type: 'function_call', name: 'echo', call_id, arguments: '{}' }))
  f.complete(calls)
  const { response_id } = await first
  const dispatch = id => f.rpc.emit('request', { id, method: 'item/tool/call',
    params: { threadId: 'th-1', turnId: 'turn', callId: id, tool: 'echo', arguments: {} } })
  dispatch(ids[0])
  const outputs = ids.map(call_id => ({ type: 'function_call_output', call_id, output: 'ok' }))
  const tail = [{ type: 'message', role: 'developer', content: 'update', id: 'client-id' }, user('continue')]
  return { ...f, request, dispatch, response_id, outputs, tail, history: [user('task'), ...calls, ...outputs, ...tail] }
}

test('live tool context queues only the tail before serialized replies and preserves full history', async t => {
  const f = await pendingContext(t, ['a', 'b'])
  const next = f.request(f.history)
  await f.tick()
  assert.deepEqual(f.rpc.calls.map(c => c.method), ['config/read', 'thread/start', 'turn/start', 'thread/inject_items'])
  assert.deepEqual(f.rpc.calls.at(-1).params, { threadId: 'th-1', items: [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'update' }] }, user('continue')] })
  assert.deepEqual(f.rpc.replies.map(r => r.id), ['a'])
  f.dispatch('b')
  await f.tick()
  assert.deepEqual(f.rpc.replies.map(r => r.id), ['a', 'b'])
  f.complete([])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  const { cache } = await next
  assert.equal(cache.thread, 'reuse')
  assert.equal(cache.replay_tokens, 0)
  assert.deepEqual(f.host.byThread.get('th-1').history, f.history)
})

test('live tool context validates the batch and locks the session until injection is acknowledged', async t => {
  const f = await pendingContext(t)
  const extra = { previous_response_id: f.response_id }
  await assert.rejects(f.request([{ ...f.outputs[0], call_id: 'wrong' }, ...f.tail], extra), { code: 'codex_tool_outputs_required' })
  assert.equal(f.rpc.calls.length, 3)
  const original = f.rpc.call.bind(f.rpc)
  let ack
  f.rpc.call = (method, params) => method === 'thread/inject_items'
    ? new Promise(resolve => { ack = resolve }) : original(method, params)
  const next = f.request([...f.outputs, ...f.tail], extra)
  await f.tick()
  assert.equal(typeof ack, 'function')
  await assert.rejects(f.request(f.history), { code: 'codex_session_busy' })
  assert.equal(f.rpc.replies.length, 0)
  ack({})
  await f.tick()
  assert.equal(f.rpc.replies.length, 1)
  f.complete([])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  assert.equal((await next).cache.thread, 'reuse')
})

test('live tool context waits for the matching late tool RPC before injecting', async t => {
  const f = await pendingContext(t)
  const session = f.host.byThread.get('th-1')
  session.pending.clear()
  const next = f.request(f.history)
  await f.tick()
  assert.equal(f.rpc.calls.length, 3)
  f.dispatch('a')
  await f.tick()
  assert.equal(f.rpc.calls.at(-1).method, 'thread/inject_items')
  assert.equal(f.rpc.replies.length, 1)
  f.complete([])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  assert.equal((await next).cache.thread, 'reuse')
})

test('uncertain context injection never submits results or retries on the same thread', async t => {
  const f = await pendingContext(t)
  const original = f.rpc.call.bind(f.rpc)
  f.rpc.call = async (method, params) => {
    const result = await original(method, params)
    if (method === 'thread/inject_items') throw Object.assign(new Error('timeout'), { code: 'codex_rpc_timeout' })
    return result
  }
  await assert.rejects(f.request(f.history), { code: 'codex_rpc_timeout' })
  assert.equal(f.rpc.replies.length, 0)
  assert.equal(f.rpc.calls.at(-1).method, 'turn/interrupt')
  await assert.rejects(f.request([...f.outputs, ...f.tail], { previous_response_id: f.response_id }), { code: 'codex_rpc_timeout' })
  assert.equal(f.rpc.calls.filter(c => c.method === 'thread/start').length, 1)
})

for (const reason of ['rejected', 'settings', 'version']) {
  test(`live tool context falls back without duplicate replies on ${reason}`, async t => {
    const f = await pendingContext(t)
    if (reason === 'version') f.rpc.start = async () => ({ userAgent: 'Codex-VMapi/0.169.0 (Linux)' })
    const original = f.rpc.call.bind(f.rpc)
    f.rpc.call = async (method, params) => {
      const result = await original(method, params)
      if (method === 'thread/inject_items' && params.threadId === 'th-1')
        throw Object.assign(new Error('unsupported'), { code: 'codex_rpc_error' })
      if (method === 'turn/interrupt') f.notify('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
      return result
    }
    const next = f.request(f.history, reason === 'settings' ? { instructions: 'new policy' } : {})
    await f.tick()
    const injections = f.rpc.calls.filter(c => c.method === 'thread/inject_items')
    assert.deepEqual(injections.map(c => c.params.threadId), reason === 'rejected' ? ['th-1', 'th-2'] : ['th-2'])
    assert.equal(injections.at(-1).params.items.length, f.history.length - 1)
    assert.deepEqual(f.rpc.calls.at(-1).params.input, [{ type: 'text', text: 'continue', textElements: [] }])
    f.notify('rawResponse/completed', { threadId: 'th-2', responseId: 'new', usage })
    f.notify('turn/completed', { threadId: 'th-2', turn: { id: 'turn', status: 'completed' } })
    assert.equal((await next).cache.thread, 'tool_context')
    assert.equal(f.rpc.replies.length, 0)
  })
}

test('pending tool results followed by developer updates rebase complete history after stopping the old turn', async (t) => {
  const f=fixture(t),events=[],tools=[{type:'function',name:'echo'}]
  const first=f.host.request({operation:'responses',thread_id:'pending-context',body:{model:'test',tools,input:[user('task')]}},{onEvent:e=>events.push(e)})
  await f.tick();const call={type:'function_call',name:'echo',call_id:'tail-call',arguments:'{}'}
  f.complete([call]);const {response_id}=await first
  const original=f.rpc.call.bind(f.rpc)
  f.rpc.call=async(method,params)=>{const result=await original(method,params);if(method==='turn/interrupt')f.notify('turn/completed',{turn:{id:'turn',status:'interrupted'}});return result}
  const output={type:'function_call_output',call_id:'tail-call',output:'result'},context={type:'message',role:'developer',content:'updated context'}
  const next=f.host.request({operation:'responses',body:{model:'test',tools,previous_response_id:response_id,input:[output,context]}},{onEvent:e=>events.push(e)})
  await f.tick();await f.tick()
  assert.equal(f.rpc.calls.filter(c=>c.method==='thread/start').length,2)
  assert.deepEqual(f.rpc.calls.find(c=>c.method==='thread/inject_items').params.items,[user('task'),call,output,
    { ...context, content: [{ type: 'input_text', text: context.content }] }])
  assert.deepEqual(f.rpc.calls.filter(c=>c.method==='turn/start').at(-1).params.input,[])
  for(const [method,params] of [['rawResponseItem/completed',{item:{type:'message',role:'assistant',content:[{type:'output_text',text:'continued'}]}}],['rawResponse/completed',{responseId:'tail-new',usage}],['turn/completed',{turn:{id:'turn',status:'completed'}}]])f.rpc.emit('notification',{method,params:{threadId:'th-2',turnId:'turn',...params}})
  await next
  assert.equal(f.rpc.replies.length,0,'results are historical data on the new thread, never submitted twice')
})

for(const channel of ['error','turn/completed']) {
  test(`known upstream input-ID rejection has an accurate safe 400 classification (${channel})`,async t=>{
    const f=fixture(t)
    const pending=f.host.request({operation:'responses',body:{model:'test',input:[user('test')]}})
    const rejected=assert.rejects(pending,e=>{
      assert.equal(e.status,400);assert.equal(e.code,'unsupported_parameter');assert.equal(e.upstream_status,400)
      assert.equal(e.param,'input');assert.match(e.message,/输入项.*ID/);assert.doesNotMatch(e.message,/private-debug/);return true
    })
    await f.tick()
    const error={codexErrorInfo:'other',message:'{"type":"error","error":{"message":"This request does not support user-supplied input item IDs.","type":"invalid_request_error","param":"input","code":"unsupported_parameter"},"status":400}',additionalDetails:'private-debug'}
    if(channel==='error')f.notify('error',{error,willRetry:false})
    else f.notify('turn/completed',{turn:{id:'turn',status:'failed',error}})
    await rejected
  })
}

for (const channel of ['error', 'turn/completed']) {
  test(`encrypted identity mismatch is classified safely as an upstream 400 (${channel})`, async t => {
    const f=fixture(t), pending=f.host.request({operation:'responses',body:{model:'test',input:[user('test')]}})
    const rejected=assert.rejects(pending,e=>{
      assert.equal(e.status,400); assert.equal(e.code,'invalid_encrypted_content');assert.equal(e.upstream_status,400)
      assert.match(e.message,/加密历史/); assert.doesNotMatch(e.message,/secret-rs-id|private diagnostic/);return true
    })
    await f.tick()
    const error={codexErrorInfo:'other',message:JSON.stringify({type:'error',error:{message:'The encrypted content for item secret-rs-id could not be verified. Reason: Encrypted content item_id did not match the target item id.',type:'invalid_request_error',param:null,code:'invalid_encrypted_content'},status:400}),additionalDetails:'private diagnostic'}
    if(channel==='error')f.notify('error',{error,willRetry:false})
    else f.notify('turn/completed',{turn:{id:'turn',status:'failed',error}})
    await rejected
  })
}

test('complete full history can supersede an obsolete pending tool batch without replying to old calls', async (t) => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', thread_id: 'supersede', body: { model: 'test', tools, input: [user('go')] } }, { onEvent: e => events.push(e) })
  await f.tick()
  const call = { type: 'function_call', name: 'echo', call_id: 'old-call', arguments: '{}' }
  f.complete([call]); await first
  const rpcCall = f.rpc.call.bind(f.rpc)
  f.rpc.call = async (method, params) => {
    if (method === 'turn/interrupt') f.notify('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
    if (method === 'thread/start') { f.rpc.calls.push({ method, params }); return { thread: { id: 'th-2' } } }
    return rpcCall(method, params)
  }
  const output = { type: 'function_call_output', call_id: 'old-call', output: 'already completed' }
  // A replay/branch includes context after the old tool and an independent completed call.
  const other = { ...call, call_id: 'branch-call' }
  const second = f.host.request({ operation: 'responses', thread_id: 'supersede', body: { model: 'test', tools,
    input: [user('go'), call, output, other, { ...output, call_id: 'branch-call' }] } }, { onEvent: e => events.push(e) })
  await f.tick(); await f.tick()
  for (const [method, params] of [['rawResponseItem/completed', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'resumed' }] } }], ['rawResponse/completed', { responseId: 'fresh', usage }], ['turn/completed', { turn: { id: 'turn', status: 'completed' } }]])
    f.rpc.emit('notification', { method, params: { threadId: 'th-2', turnId: 'turn', ...params } })
  await second
  assert.equal(f.rpc.replies.length, 0)
  assert.equal(f.rpc.calls.filter(c => c.method === 'thread/start').length, 2)
})

test('a complete alternate history replaces stale call ids while unresolved histories remain rejected', async (t) => {
  const f = fixture(t), tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', thread_id: 'branch', body: { model: 'test', tools, input: [user('go')] } })
  await f.tick(); f.complete([{ type: 'function_call', name: 'echo', call_id: 'stale', arguments: '{}' }]); await first
  const branch = { type: 'function_call', name: 'echo', call_id: 'correct', arguments: '{}' }
  await assert.rejects(f.host.request({ operation: 'responses', thread_id: 'branch', body: { model: 'test', tools, input: [user('go'), branch] } }), { code: 'codex_history_mismatch' })
  const rpcCall = f.rpc.call.bind(f.rpc)
  f.rpc.call = async (method, params) => {
    if (method === 'turn/interrupt') f.notify('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
    if (method === 'thread/start') { f.rpc.calls.push({ method, params }); return { thread: { id: 'th-2' } } }
    return rpcCall(method, params)
  }
  const next = f.host.request({ operation: 'responses', thread_id: 'branch', body: { model: 'test', tools,
    input: [user('go'), branch, { type: 'function_call_output', call_id: 'correct', output: 'done' }] } })
  await f.tick(); await f.tick()
  for (const [method, params] of [['rawResponseItem/completed', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }], ['rawResponse/completed', { responseId: 'fresh', usage }], ['turn/completed', { turn: { id: 'turn', status: 'completed' } }]])
    f.rpc.emit('notification', { method, params: { threadId: 'th-2', turnId: 'turn', ...params } })
  await next; assert.equal(f.rpc.replies.length, 0)
})

test('replayed raw tool calls cannot be announced or awaited again after their results were delivered', async (t) => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const call = id => ({ type: 'function_call', name: 'echo', call_id: id, arguments: '{}' })
  const first = f.host.request({ operation: 'responses', body: { model: 'test', tools, input: [user('go')] } }, { onEvent: e => events.push(e) })
  await f.tick(); f.complete([call('a')]); const previous = await first
  f.rpc.emit('request', { id: 'rpc-a', method: 'item/tool/call', params: { threadId: 'th-1', turnId: 'turn', callId: 'a', tool: 'echo', arguments: {} } })
  const second = f.host.request({ operation: 'responses', body: { model: 'test', tools, previous_response_id: previous.response_id, input: [{ type: 'function_call_output', call_id: 'a', output: 'done' }] } }, { onEvent: e => events.push(e) })
  await f.tick(); f.complete([call('a'), call('b')]); await second
  assert.deepEqual(events.at(-1).response.output.filter(x => x.call_id).map(x => x.call_id), ['b'])
  assert.deepEqual([...f.host.sessions.values()][0].expected, new Set(['b']))
})

test('duplicate raw notifications in one response produce one external tool item', async (t) => {
  const f = fixture(t), events = [], tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', body: { model: 'test', tools, input: [user('go')] } }, { onEvent: e => events.push(e) })
  await f.tick();const call = { type: 'function_call', name: 'echo', call_id: 'a', arguments: '{}' };f.complete([call, call]);await first
  assert.equal(events.at(-1).response.output.length, 1)
})

test('a completed-turn interrupt race does not reject a valid full-history rebase', async (t) => {
  const f = fixture(t), tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', thread_id: 'interrupt-race', body: { model: 'test', tools, input: [user('go')] } })
  await f.tick();const call = { type: 'function_call', name: 'echo', call_id: 'a', arguments: '{}' };f.complete([call]);await first
  const original = f.rpc.call.bind(f.rpc)
  f.rpc.call = async (method, params) => {
    if (method === 'turn/interrupt') {
      f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
      throw Object.assign(new Error('already ended'), { code: 'codex_rpc_error', rpcMethod: method })
    }
    if (method === 'thread/start') { f.rpc.calls.push({ method, params }); return { thread: { id: 'th-2' } } }
    return original(method, params)
  }
  const next = f.host.request({ operation: 'responses', thread_id: 'interrupt-race', body: { model: 'test', tools,
    input: [user('go'), call, { type: 'function_call_output', call_id: 'a', output: 'ok' }, { type: 'message', role: 'developer', content: 'updated' }] } })
  void next.catch(() => {})
  await f.tick(); await f.tick()
  for (const [method, params] of [['rawResponseItem/completed', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }], ['rawResponse/completed', { responseId: 'fresh', usage }], ['turn/completed', { turn: { id: 'turn', status: 'completed' } }]])
    f.rpc.emit('notification', { method, params: { threadId: 'th-2', turnId: 'turn', ...params } })
  await next
})

test('full completed history recovers a failed still-running tool turn after confirmed interruption', async (t) => {
  const f = fixture(t), tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = f.host.request({ operation: 'responses', thread_id: 'failed-running', body: { model: 'test', tools, input: [user('go')] } })
  await f.tick();const call = { type: 'function_call', name: 'echo', call_id: 'a', arguments: '{}' };f.complete([call]);const previous = await first
  const session = [...f.host.sessions.values()][0]
  session.failure = Object.assign(new Error('timeout'), { code: 'codex_tool_request_timeout' })
  await assert.rejects(f.host.request({ operation: 'responses', body: { model: 'test', tools, previous_response_id: previous.response_id, input: [{ type: 'function_call_output', call_id: 'a', output: 'done' }] } }), { code: 'codex_tool_request_timeout' })
  const original = f.rpc.call.bind(f.rpc)
  f.rpc.call = async (method, params) => {
    if (method === 'turn/interrupt') f.notify('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
    if (method === 'thread/start') { f.rpc.calls.push({ method, params }); return { thread: { id: 'th-2' } } }
    return original(method, params)
  }
  const next = f.host.request({ operation: 'responses', thread_id: 'failed-running', body: { model: 'test', tools,
    input: [user('go'), call, { type: 'function_call_output', call_id: 'a', output: 'done' }] } })
  void next.catch(() => {})
  await f.tick();await f.tick()
  for (const [method, params] of [['rawResponseItem/completed', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }], ['rawResponse/completed', { responseId: 'fresh', usage }], ['turn/completed', { turn: { id: 'turn', status: 'completed' } }]])
    f.rpc.emit('notification', { method, params: { threadId: 'th-2', turnId: 'turn', ...params } })
  await next;assert.equal(f.rpc.replies.length, 0)
})

test('client quota cache merges sparse notifications without an upstream quota RPC', async t => {
  const snapshots = []
  const { rpc } = fixture(t, { publishAccountSnapshot: value => snapshots.push(value) })
  assert.equal(snapshots.length, 0)
  rpc.emit('notification', { method: 'account/rateLimits/updated', params: {
    rateLimits: { limitId: 'codex', primary: { usedPercent: 95, resetsAt: 1900000000 }, planType: 'plus' },
  } })
  rpc.emit('notification', { method: 'account/rateLimits/updated', params: {
    rateLimits: { limitId: 'codex', secondary: { usedPercent: 15, resetsAt: 1900400000 }, primary: null },
  } })
  const snapshot = snapshots.at(-1)
  assert.equal(snapshot.rate_limits[0].primary.used_percent, 95)
  assert.equal(snapshot.rate_limits[0].secondary.used_percent, 15)
  assert.equal(snapshot.rate_limits[0].plan_type, 'plus')
  assert.ok(snapshot.observed_at)
  assert.equal(rpc.calls.some(({ method }) => method === 'account/rateLimits/read'), false)
})

test('scheduled turns retain the native thread across the ordinary idle timeout', async t => {
  const f = fixture(t, { sessionIdleMs: 15 })
  const first = f.host.request({ operation: 'responses', caller_scope: 'master', thread_id: 'scheduled-test',
    resident_scheduled: true, body: { model: 'test', input: [user('scheduled one')] } })
  await f.tick(); f.complete([]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  const previous = await first
  await new Promise(resolve => setTimeout(resolve, 40))
  const second = f.host.request({ operation: 'responses', caller_scope: 'master', thread_id: 'scheduled-test',
    resident_scheduled: true, body: { model: 'test', previous_response_id: previous.response_id, input: [user('scheduled two')] } })
  const carried = assert.doesNotReject(second)
  await f.tick(); f.complete([]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await carried
  assert.equal(f.rpc.calls.filter(call => call.method === 'thread/start').length, 1)
})

test('cache retention tiers preserve tool timeouts and favor a reused long history', async t => {
  const {host} = fixture(t)
  const short = { historyBytes: 4000, expected:new Set() }
  const long = { ...short, historyBytes: 500000 }
  const huge = { ...short, historyBytes: 2050000 }
  assert.equal(host.retentionMs(short), 1800000)
  assert.equal(host.retentionMs(long), 7200000)
  assert.equal(host.retentionMs(huge), 14400000)
  assert.equal(host.retentionMs({ ...huge, expected:new Set(['tool']) }), host.toolIdleMs)
  host.historyBytes = host.maxHistoryBytes
  assert.equal(host.retentionMs(huge), 1800000)
})

test('reordering equivalent function declarations keeps the live official thread', async t => {
  const f = fixture(t)
  const tools = ['one','two'].map(name => ({ type:'function', name, parameters:{type:'object'} }))
  const call = (tools, input) => f.host.request({ operation:'responses', thread_id:'stable', body:{ model:'test', input, tools } })
  const first = call(tools, [user('first')])
  await f.tick()
  f.complete([])
  f.notify('turn/completed', { turn: { id:'turn', status:'completed' } })
  await first
  const next = call([...tools].reverse(), [user('first'), user('next')])
  await f.tick()
  f.complete([])
  f.notify('turn/completed', { turn: { id:'turn', status:'completed' } })
  assert.equal((await next).cache.thread, 'reuse')
  assert.equal(f.rpc.count, 1)
})

test('Fast and standard settings are sent to official turn/start only, without replacing the thread', async t => {
  const f = fixture(t)
  let previous_response_id
  for (const [model,service_tier] of [['gpt-5.4','priority'],['gpt-5.5','default']]) {
    const pending = f.host.request({operation:'responses',thread_id:'dispatch',
      body:{model,service_tier,previous_response_id,input:[user('next')]}})
    await f.tick()
    const turn=f.rpc.calls.at(-1)
    assert.equal(turn.method,'turn/start')
    assert.equal(turn.params.serviceTierForTurn,service_tier)
    assert.equal(turn.params.model,model)
    assert.equal(turn.params.serviceTier,undefined)
    f.complete([])
    f.notify('turn/completed',{turn:{id:'turn',status:'completed'}})
    previous_response_id=(await pending).response_id
  }
  assert.equal(f.rpc.count,1)
})

test('Astra forwards persistent with audio in history and the user turn', async t => {
  const f = fixture(t)
  const audio = { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }
  const item = { type: 'message', role: 'user', content: [audio] }
  const pending = f.host.request({ operation: 'responses', thread_id: 'media', body: {
    model: 'gpt-6.3-astra', reasoning: { effort: 'persistent' }, input: [item, user('again'), item],
  } })
  await f.tick()
  const turn = f.rpc.calls.find(c => c.method === 'turn/start').params
  assert.equal(turn.effort, 'persistent')
  assert.deepEqual(turn.input, [{ type: 'audio', url: 'data:audio/wav;base64,UklGRg==' }])
  const history = f.rpc.calls.find(c => c.method.includes('inject')).params.items
  assert.equal(history[0].content[0].audio_url, turn.input[0].url)
  f.complete([]); f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await pending
})

test('Astra tool replies with a disabled placeholder inherit the pending Persistent turn', async t => {
  const { toCodexResponses } = await import('../../src/lib/protocol/codex-convert.mjs')
  const f = fixture(t)
  const model = 'gpt-6.3-astra'
  const tools = [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }]
  const reasoning = { effort: 'disabled', summary: 'auto', context: 'all_turns' }
  const request = fields => f.host.request({ operation: 'responses', thread_id: 'persistent-tools',
    body: toCodexResponses('openai.responses', { model, tools, reasoning, ...fields }).body })
  const first = request({ input: [user('go')],
    client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ model, reasoning_effort: 'persistent' }) } })
  await f.tick()
  const call = { type: 'function_call', name: 'echo', call_id: 'a', arguments: '{}' }
  f.complete([call])
  await first
  f.rpc.emit('request', { id: 'rpc-a', method: 'item/tool/call',
    params: { threadId: 'th-1', turnId: 'turn', callId: 'a', tool: 'echo', arguments: {} } })
  const input = [user('go'), call, { type: 'function_call_output', call_id: 'a', output: 'done' }]
  for (const change of [{ reasoning: { effort: 'high' } }, { reasoning: { ...reasoning, summary: 'detailed' } },
    { model: 'gpt-6.2-sol' }]) {
    await assert.rejects(request({ input, ...change }), { code: 'codex_session_settings_changed' })
  }
  assert.equal(f.rpc.replies.length, 0)
  const second = assert.doesNotReject(request({ input, client_metadata: {
    'x-codex-turn-metadata': JSON.stringify({ model, reasoning_effort: 'disabled' }),
  } }))
  await f.tick()
  f.complete([])
  f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await second
  assert.deepEqual(f.rpc.calls.filter(c => c.method === 'turn/start').map(c => c.params.effort), ['persistent'])
  assert.deepEqual(f.rpc.replies.map(r => r.id), ['rpc-a'])
})

test('Astra Persistent accepts 95 history items plus assistant, custom call, output and queued user input', async t => {
  const { toCodexResponses } = await import('../../src/lib/protocol/codex-convert.mjs')
  const f = fixture(t)
  f.rpc.start = async () => ({ userAgent: 'Codex-VMapi/0.177.3 (Linux)' })
  const model = 'gpt-6.3-astra'
  const request = (input, meta) => f.host.request({ operation: 'responses', thread_id: 'long-astra',
    body: toCodexResponses('openai.responses', {
      model, input, reasoning: { effort: 'disabled', summary: 'auto', context: 'all_turns' },
      client_metadata: { 'x-codex-turn-metadata': JSON.stringify(meta) },
    }).body })
  const history = [{ type: 'additional_tools', tools: [{ type: 'custom', name: 'echo' }] },
    ...Array.from({ length: 93 }, (_, i) => ({ type: 'message', role: 'developer', content: String(i) })), user('go')]
  const first = request(history, { model, reasoning_effort: 'persistent' })
  await f.tick()
  const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] }
  const call = { type: 'function_call', name: 'echo', call_id: 'echo-1', arguments: '{"input":"ok"}' }
  f.complete([assistant, call])
  await first
  f.rpc.emit('request', { id: 'echo-rpc', method: 'item/tool/call', params: {
    threadId: 'th-1', turnId: 'turn', callId: call.call_id, tool: call.name, arguments: { input: 'ok' },
  } })
  const tail = user('continue')
  const input = [...history, assistant, { type: 'custom_tool_call', name: 'echo', call_id: call.call_id, input: 'ok' },
    { type: 'custom_tool_call_output', call_id: call.call_id, output: 'done' }, tail]
  assert.equal(input.length, 99)
  const next = request(input, { model })
  await Promise.all([next, (async () => {
    await f.tick()
    f.complete([])
    f.notify('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  })()])
  assert.deepEqual(f.rpc.calls.filter(c => c.method === 'turn/start').map(c => c.params.effort), ['persistent'])
  assert.deepEqual(f.rpc.calls.filter(c => c.method === 'thread/inject_items').at(-1).params.items, [tail])
  assert.deepEqual(f.rpc.replies.map(r => r.id), ['echo-rpc'])
})

test('Astra compaction with a pending tool cannot block the next window or consume its predecessor’s call', async t => {
  const { runCodexKernelHop } = await import('../../src/lib/protocol/handle-codex.mjs')
  const f = fixture(t)
  const session = { session_id: 'same-conversation', input_format: 'openai.responses' }
  const tools = [{ type: 'function', name: 'echo' }]
  const request = (index, kind, input) => {
    const headers = { 'x-codex-turn-metadata': JSON.stringify({
      request_kind: kind, window_number: index, context_window_id: '01a2a429-b1f9-7651-8f43-51c19c3d5ed' + index,
    }) }
    const body = { model: 'gpt-6.3-astra', tools, input, reasoning: { effort: 'persistent' } }
    return runCodexKernelHop({ args: { body, envelope: { headers, session, body } },
      hop: async ({ envelope }) => {
        const result = await f.host.request({ operation: 'responses', thread_id: envelope.session.session_id, body: envelope.body })
        return { ok: true, status: 200, body: result }
      } })
  }
  const call = { type: 'function_call', call_id: 'pending', name: 'echo', arguments: '{}' }
  const task = user('task')
  const first = request(5, 'turn', [task])
  await f.tick()
  f.complete([call])
  await first
  f.rpc.emit('request', { id: 'rpc-old', method: 'item/tool/call', params: {
    threadId: 'th-1', turnId: 'turn', callId: call.call_id, tool: call.name, arguments: {},
  } })
  const finish = async (promise, threadId) => {
    await f.tick()
    f.notify('rawResponse/completed', { threadId, responseId: 'done-' + threadId, usage })
    f.notify('turn/completed', { threadId, turn: { id: 'turn', status: 'completed' } })
    await promise
  }
  const output = { type: 'function_call_output', call_id: 'pending', output: 'result' }
  await finish(request(5, 'compaction', [task, call, output, user('summarize')]), 'th-2')
  await finish(request(6, 'turn', [user('summary'), { role: 'developer', content: 'context' }]), 'th-3')
  assert.deepEqual(f.rpc.calls.filter(c => c.method === 'thread/start').map(c => c.params.dynamicTools.length), [1, 0, 1])
  assert.equal(f.rpc.replies.length, 0)
  assert.equal(f.rpc.calls.some(c => c.method === 'turn/interrupt'), false)
  await finish(request(5, 'turn', [task, call, output]), 'th-1')
  assert.deepEqual(f.rpc.replies.map(r => r.id), ['rpc-old'])
})
