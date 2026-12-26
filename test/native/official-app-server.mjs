// Called only by official-app-server.py in its loopback-only network namespace.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { CodexAppServerHost } from '../../src/lib/transport/codex-app-server-host.mjs'
const [binary, home, ca, mode, proxy = '', model = 'gpt-6.1-sol'] = process.argv.slice(2)
const host = new CodexAppServerHost({ binary, home, cwd: `${home}/workspace`, proxy,
  extraEnv: { CODEX_CA_CERTIFICATE: ca, CODEX_REFRESH_TOKEN_URL_OVERRIDE: process.env.TEST_REFRESH_URL },
  requestMs: mode === 'nested' ? 8000 : 30000, toolWaitMs: 5000 })
const notifications = [], events = []
const rpcAudit = { delivered: [], replied: [] }
host.rpc.on('request', (message) => { if (message.method === 'item/tool/call') rpcAudit.delivered.push(message.params.callId) })
const reply = host.rpc.reply.bind(host.rpc)
host.rpc.reply = async (id, result) => { rpcAudit.replied.push(id); return reply(id, result) }
host.rpc.on('notification', (message) => { notifications.push(message) })
const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
const clientInput = (tools, text) => process.env.TEST_REPEAT_DECLARATIONS === '1'
  ? [{ type: 'additional_tools', tools: process.env.TEST_REVISE_DECLARATIONS === '1' ? tools.map((t) => t.type === 'namespace'
    ? { ...t, description: 'Older namespace revision', tools: t.tools.map((tool) => ({ ...tool, description: 'Older tool revision',
      ...(tool.type === 'function' ? { parameters: { type: 'object', properties: { legacy: { type: 'string' } } } } : {}) })) }
    : { ...t, description: 'Older tool revision' }) : tools }, user('Earlier offline turn.'),
    { type: 'additional_tools', tools: tools.filter((tool) => tool.type === 'namespace').slice(0, 1) }, user(text)]
  : [user(text)]
try {
  await host.start()
  const identityVersion = /^Codex-VMapi\/([0-9.]+).*\(Codex-VMapi; 1\.0\.0\)$/.exec(host.identity.userAgent)
  assert.ok(identityVersion, 'official identity must retain the bridge name and integration version')
  assert.equal(identityVersion[1], process.env.TEST_CODEX_BINARY_VERSION || '0.177.3')
  if (mode === 'blocked') {
    await assert.rejects(host.request({ operation: 'quota_read' }))
    console.log(JSON.stringify({ ok: true, mode }))
    host.stop()
    process.exit(0)
  }
  const quota = await host.request({ operation: 'quota_read' })
  assert.equal(quota.rate_limits[0].primary.used_percent, 23)
  const models = await host.request({ operation: 'models_read' })
  assert.ok(models.models.some((m) => m.slug === model), `Official model/list did not include ${model}`)
  if (mode === 'text') {
    const replay = process.env.TEST_HISTORY_ECHO === '1' ? [user('Previous offline task.'),
      { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'HISTORY_MUST_NOT_BE_REPLAYED_AS_OUTPUT' }] },
      { type: 'reasoning', id: 'offline-history-reasoning', summary: [], encrypted_content: 'OFFLINE_HISTORY_OPAQUE' }] : []
    const request = { operation: 'responses', thread_id: 'integration', body: { model,
      input: [...replay, user('Say hello.')], reasoning: { effort: 'high' } } }
    if (process.env.TEST_ASTRA_MEDIA) {
      const { toCodexResponses } = await import('../../src/lib/protocol/codex-convert.mjs')
      const { prepareAstraMedia } = await import('../../src/lib/protocol/astra-media.mjs')
      const clip = JSON.parse(fs.readFileSync(process.env.TEST_ASTRA_MEDIA))
      const converted = toCodexResponses('openai.chat', { model, reasoning_effort: 'persistent',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe the clip' },
          { type: 'video_url', video_url: { url: 'data:video/mp4;base64,QUJD' } }] }] })
      request.body = await prepareAstraMedia(converted.body, { decode: async () => clip })
    }
    const first = await host.request(request, { onEvent: (e) => events.push(e) })
    assert.equal(events.at(-1).type, 'response.completed')
    assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
    assert.equal(events.at(-1).response.usage.input_tokens, 5)
    assert.equal(events.some((e) => e.type === 'response.output_text.delta'), true)
    if (replay.length) {
      assert.equal(events.at(-1).response.output.length, 1, 'injected history is not fresh model output')
      assert.ok(notifications.some(n => n.method === 'rawResponseItem/completed' && n.params.item.type === 'reasoning' &&
        n.params.item.id === 'offline-history-reasoning'), 'official executable must actually emit injected raw history')
      assert.doesNotMatch(JSON.stringify(events), /HISTORY_MUST_NOT_BE_REPLAYED_AS_OUTPUT|OFFLINE_HISTORY_OPAQUE/)
    }
    await host.request({ operation: 'responses', body: { model,
      previous_response_id: first.response_id, input: [user('Again.')] } }, { onEvent: (e) => events.push(e) })
  } else if (mode === 'client-nested') {
    const fixture = JSON.parse(fs.readFileSync(process.env.TEST_CLIENT_FIXTURE, 'utf8')), tools = fixture.tools
    let response = await host.request({ operation: 'responses', thread_id: 'all-client-nested', body: {
      model, tools, input: clientInput(tools, 'Call all client tools through official code mode.') } }, { onEvent: (event) => events.push(event) })
    for (const expected of fixture.expected) {
      const call = events.at(-1).response.output.find((item) => ['function_call', 'custom_tool_call'].includes(item.type))
      assert.ok(call, 'nested tool call missing')
      assert.deepEqual({ name: call.name, namespace: call.namespace || null, type: call.type }, expected)
      response = await host.request({ operation: 'responses', body: { model, tools, previous_response_id: response.response_id,
        input: [{ type: call.type === 'custom_tool_call' ? 'custom_tool_call_output' : 'function_call_output', call_id: call.call_id, output: 'OFFLINE_TOOL_RESULT' }] } },
        { onEvent: (event) => events.push(event) })
    }
    assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
    if (process.env.TEST_REVISE_DECLARATIONS === '1') {
      const revised = tools.map((t) => t.type === 'namespace' ? { ...t, description: 'Next revision', tools: t.tools.map((tool) => ({ ...tool, description: 'Next revision' })) } : { ...t, description: 'Next revision' })
      await host.request({ operation: 'responses', body: { model, tools: revised, previous_response_id: response.response_id,
        input: [user('Continue after updating the declared tools.')] } }, { onEvent: (event) => events.push(event) })
      assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
    }
  } else if (mode === 'client-tools') {
    const fixture = JSON.parse(fs.readFileSync(process.env.TEST_CLIENT_FIXTURE, 'utf8'))
    const tools = fixture.tools
    const initialInput = clientInput(tools, 'Call the declared client tools with offline test values.')
    if (process.env.TEST_NON_USER_TAIL === '1') initialInput.push(
      {type:'custom_tool_call',namespace:'functions',name:'removed_tool',call_id:'old-restored',input:'OFFLINE_RAW'},
      {type:'custom_tool_call_output',call_id:'old-restored',output:'OFFLINE_RESULT'},
      {type:'message',role:'developer',content:[{type:'input_text',text:'Continue from this updated developer context.'}]})
    if (process.env.TEST_HISTORY_ITEM_IDS === '1') {
      for (let i = 0; i < initialInput.length; i++) initialInput[i] = { ...initialInput[i], id: `client-replay-${i}` }
      initialInput.splice(-1, 0, {type:'reasoning',id:'client-replay-reasoning',summary:[],encrypted_content:'OFFLINE_REPLAY_OPAQUE'})
    }
    if (process.env.TEST_BOUND_REASONING) {
      const bound = JSON.parse(process.env.TEST_BOUND_REASONING)
      const index = initialInput.findIndex(item => item.type === 'reasoning')
      if (index >= 0) initialInput[index] = bound
      else initialInput.splice(-1, 0, bound)
    }
    const first = await host.request({ operation: 'responses', thread_id: 'all-client-tools', body: {
      model, tools, input: initialInput } },
    { onEvent: (event) => events.push(event) })
    const calls = events.at(-1).response.output.filter((item) => ['function_call', 'custom_tool_call'].includes(item.type))
    assert.equal(calls.length, fixture.expected.length)
    assert.deepEqual(calls.map((item) => ({ name: item.name, namespace: item.namespace || null, type: item.type })), fixture.expected)
    for (const call of calls) {
      if (call.type === 'custom_tool_call') assert.equal(call.input, 'OFFLINE_CUSTOM_INPUT')
      else assert.deepEqual(JSON.parse(call.arguments), { offline: true })
    }
    const results = calls.map((call) => ({ type: call.type === 'custom_tool_call' ? 'custom_tool_call_output' : 'function_call_output',
      call_id: call.call_id, output: 'OFFLINE_TOOL_RESULT' }))
    if (process.env.TEST_PENDING_CONTEXT_TAIL === '1') results.push({type:'message',role:'developer',content:[{type:'input_text',text:'Context update after completed tool results.'}]})
    const firstOutput = events.at(-1).response.output
    const cacheAudit = process.env.TEST_SESSION_CACHE_AUDIT === '1'
    const second = await host.request({ operation: 'responses', ...(cacheAudit ? { thread_id: 'all-client-tools' } : {}),
      body: { model, tools, ...(cacheAudit ? {} : { previous_response_id: first.response_id }),
      input: cacheAudit ? [...initialInput, ...firstOutput.map((item) => item.type === 'reasoning' ? { ...item, content: [] } : item), ...results] : results } },
      { onEvent: (event) => events.push(event) })
    assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
    assert.ok(events.at(-1).response.output.every((item) => !item.type.endsWith('_output')), 'internal tool results leaked')
    if (cacheAudit) {
      const third = await host.request({ operation: 'responses', thread_id: 'all-client-tools', body: { model, tools,
        instructions: 'Scoped instructions', input: [
          {...user('Edited authoritative context.'),...(process.env.TEST_HISTORY_ITEM_IDS==='1'?{id:'client-replay-edited'}:{})},
          user('Continue using this context.')] } },
        { onEvent: (event) => events.push(event) })
      await host.request({ operation: 'responses', body: { model, previous_response_id: third.response_id,
        input: [user('Delta with inherited tools and instructions.')] } }, { onEvent: (event) => events.push(event) })
      assert.equal(host.sessions.size, 1); assert.equal(host.responses.size, 1); assert.equal(host.byThread.size, 1)
      assert.equal([...host.sessions.values()][0].normalized.instructions, 'Scoped instructions')
      assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
    }
    if (process.env.TEST_REVISE_DECLARATIONS === '1') {
      const revised = tools.map((t) => t.type === 'namespace' ? { ...t, description: 'Next revision', tools: t.tools.map((tool) => ({ ...tool, description: 'Next revision' })) } : { ...t, description: 'Next revision' })
      await host.request({ operation: 'responses', body: { model, tools: revised, previous_response_id: second.response_id,
        input: [user('Continue after updating the declared tools.')] } }, { onEvent: (event) => events.push(event) })
      assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
    }
  } else if (mode === 'nested') {
    const tools = [{ type: 'function', name: 'echo', description: 'Return the text.', parameters: {
      type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } }]
    const first = await host.request({ operation: 'responses', thread_id: 'nested', body: { model, tools,
      input: [user('Call echo.')] } }, { onEvent: (e) => events.push(e) })
    const call = events.at(-1).response.output.find((item) => item.type === 'function_call')
    assert.equal(call.name, 'echo'); assert.deepEqual(JSON.parse(call.arguments), { text: 'TOOL_OK' })
    assert.equal(events.at(-1).response.output.some((item) => item.type === 'custom_tool_call' && item.name === 'exec'), false)
    await host.request({ operation: 'responses', body: { model, tools,
      previous_response_id: first.response_id, input: [{ type: 'function_call_output', call_id: call.call_id, output: 'TOOL_OK' }] } },
    { onEvent: (e) => events.push(e) })
    assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
  } else {
    const tools = [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'client_only', description: 'Return text.' }] }]
    const first = await host.request({ operation: 'responses', thread_id: 'tools', body: { model,
      tools, input: [user('Call client_only.')] } }, { onEvent: (e) => events.push(e) })
    const call = events.at(-1).response.output.find((item) => item.type === 'custom_tool_call')
    assert.equal(call.call_id, 'call-test'); assert.equal(call.input, 'do not execute this')
    await host.request({ operation: 'responses', body: { model, tools,
      previous_response_id: first.response_id, input: [{ type: 'custom_tool_call_output', call_id: call.call_id, output: 'client-result' }] } },
    { onEvent: (e) => events.push(e) })
    assert.equal(events.at(-1).response.output.at(-1).content[0].text, 'official-ok')
    assert.equal(host.sessions.values().next().value.turnId, notifications.find((n) => n.method === 'turn/started').params.turn.id)
  }
  const reset = await host.request({ operation: 'credits_consume', idempotency_key: 'offline-stable-key', credit_id: 'credit-1' })
  assert.equal(reset.code, 'reset')
  await host.request({ operation: 'auth_refresh' })
  assert.equal(fs.existsSync(`${home}/mcp-executed`), false, 'private MCP commands must not execute')
  console.log(JSON.stringify({ ok: true, mode, events: events.length, identity: host.identity }))
} catch (error) {
  console.error(JSON.stringify({ code: error.code, message: error.message, rpcMessage: error.rpcMessage,
    rpcAudit, state: [...host.sessions.values()].map((s) => ({ expected: [...s.expected], pending: [...s.pending.keys()], running: s.running })),
    notifications: notifications.slice(-15) }, null, 2)); process.exitCode = 1
} finally { host.stop() }
