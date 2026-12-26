import test from 'node:test'
import assert from 'node:assert/strict'
import { dynamicTools, normalizeAppServerRequest, toolOutputContent, historyDelta } from '../../src/lib/transport/codex-app-server-contract.mjs'

const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }]
test('Lite declarations are consumed once and reserved/custom tools roundtrip through supported dynamic functions', () => {
  const declaration = { type: 'namespace', name: 'functions', tools: [
    { type: 'custom', name: 'apply_patch', description: 'patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } },
    { type: 'function', name: 'echo', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
  ] }
  const result = normalizeAppServerRequest({ model: 'test', input: [{ type: 'additional_tools', tools: [declaration] }, ...input] })
  assert.deepEqual(result.items, input)
  assert.equal(result.tools.specs[0].name, 'client_functions')
  assert.equal(result.tools.specs[0].tools[0].inputSchema.required[0], 'input')
  const raw = { type: 'function_call', name: 'apply_patch', namespace: 'client_functions', call_id: 'c1', arguments: '{"input":"*** patch"}' }
  const outward = result.tools.toClient(raw)
  assert.equal(outward.type, 'custom_tool_call'); assert.equal(outward.input, '*** patch')
  assert.equal(outward.namespace, 'functions')
  assert.deepEqual(result.tools.toOfficial(outward), raw)
  const collision = dynamicTools([declaration,
    { type: 'namespace', name: 'client_functions', tools: [{ type: 'function', name: 'other' }] }])
  assert.equal(collision.specs[1].name, 'client_functions')
  assert.notEqual(collision.specs[0].name, 'client_functions')
})

test('all reserved MCP namespaces and function names roundtrip without changing caller history', () => {
  const declarations = [
    { type: 'namespace', name: 'mcp__cua_repl', tools: [{ type: 'function', name: 'js', parameters: { type: 'object', properties: { code: { type: 'string' } } } }] },
    { type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'mcp__raw', description: 'Raw input', format: { type: 'grammar', definition: 'start: /.+/' } }] },
    { type: 'function', name: 'mcp__top' }, { type: 'function', name: 'mcp' }, { type: 'function', name: 'web' },
    { type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'sleep' }] },
    { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent' }] },
  ]
  const copy = structuredClone(declarations), tools = dynamicTools(declarations)
  for (let i = 0; i < declarations.length; i++) {
    const declaration = declarations[i], spec = tools.specs[i]
    const namespaced = declaration.type === 'namespace'
    if (namespaced) {
      assert.doesNotMatch(spec.name, /^mcp(?:__|$)/)
      assert.ok(!['clock', 'collaboration'].includes(spec.name))
    }
    const clientTool = namespaced ? declaration.tools[0] : declaration
    const officialTool = namespaced ? spec.tools[0] : spec
    assert.doesNotMatch(officialTool.name, /^mcp(?:__|$)/)
    const raw = { type: 'function_call', name: officialTool.name, ...(namespaced ? { namespace: spec.name } : {}),
      call_id: `call-${i}`, arguments: clientTool.type === 'custom' ? '{"input":"raw value"}' : '{"code":"1+1"}' }
    const client = tools.toClient(raw)
    assert.equal(client.name, clientTool.name)
    assert.equal(client.namespace, namespaced ? declaration.name : undefined)
    assert.ok(tools.clientBinding(client))
    assert.ok(tools.binding(namespaced ? spec.name : undefined, officialTool.name))
    assert.deepEqual(tools.toOfficial(client), raw)
  }
  assert.deepEqual(declarations, copy)
})

test('aliases are deterministic, bounded, and do not steal caller names', () => {
  const namespace = 'mcp__' + 'x'.repeat(59), tool = 'mcp__' + 'y'.repeat(123)
  const declarations = [{ type: 'namespace', name: namespace, tools: [{ type: 'function', name: tool }] },
    { type: 'function', name: 'mcp__echo' }, { type: 'function', name: 'client_mcp__echo' }]
  const first = dynamicTools(declarations), second = dynamicTools(declarations)
  assert.deepEqual(first.specs, second.specs)
  assert.ok(first.specs[0].name.length <= 64)
  assert.ok(first.specs[0].tools[0].name.length <= 128)
  assert.equal(first.specs[2].name, 'client_mcp__echo')
  assert.notEqual(first.specs[1].name, first.specs[2].name)
  assert.equal(dynamicTools([{ type: 'function', name: 'echo' }, { type: 'function', name: 'echo' }]).specs.length, 1)
  assert.throws(() => dynamicTools([{ type: 'function', name: 'echo' }, { type: 'function', name: 'echo', parameters: { type: 'array' } }]), /冲突/)
})

test('multi-turn additional_tools namespaces merge additions and ignore repeated identical declarations', () => {
  const exec = { type: 'custom', name: 'exec', description: 'Run caller code', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } }
  const wait = { type: 'function', name: 'wait', parameters: { type: 'object', properties: { id: { type: 'string' } } } }
  const namespace = { type: 'namespace', name: 'functions', description: 'Caller tools', tools: [exec] }
  const baseline = normalizeAppServerRequest({ model: 'test', input, tools: [{ ...namespace, tools: [exec, wait] }] })
  const request = { model: 'test', tools: [namespace], input: [
    { type: 'additional_tools', tools: [structuredClone(namespace)] }, input[0],
    { type: 'message', role: 'assistant', content: 'first answer' },
    { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [structuredClone(exec), wait] }] }, input[0],
  ] }
  const copy = structuredClone(request), result = normalizeAppServerRequest(request)
  assert.deepEqual(result.tools.specs, baseline.tools.specs)
  assert.equal(result.fingerprint, baseline.fingerprint)
  assert.deepEqual(result.items, [input[0], request.input[2], input[0]])
  assert.deepEqual(request, copy)
  const raw = { type: 'function_call', name: 'exec', namespace: 'client_functions', call_id: 'call-1', arguments: '{"input":"code"}' }
  assert.deepEqual(result.tools.toOfficial(result.tools.toClient(raw)), raw)
})

test('equivalent repeated schemas and deferred tools yield one stable binding', () => {
  const tools = dynamicTools([
    { type: 'function', name: 'mcp__lazy', parameters: { type: 'object', properties: {} }, defer_loading: true },
    { type: 'function', name: 'mcp__lazy', description: '', inputSchema: { properties: {}, type: 'object' }, defer_loading: true },
    { type: 'namespace', name: 'mcp__client', tools: [{ type: 'function', name: 'echo' }, { type: 'function', name: 'echo' }] },
    { type: 'namespace', name: 'mcp__client', tools: [{ type: 'function', name: 'echo' }] },
  ])
  assert.equal(tools.specs.length, 2)
  assert.equal(tools.specs[0].tools.length, 1)
  assert.equal(tools.specs[1].tools.length, 1)
})

test('repeated namespaces cannot overwrite conflicting same-name tools or namespace descriptions', () => {
  const declaration = { type: 'namespace', name: 'functions', description: 'first', tools: [{ type: 'function', name: 'echo' }] }
  for (const replacement of [
    { ...declaration, tools: [{ type: 'function', name: 'echo', description: 'different behavior' }] },
    { ...declaration, tools: [{ type: 'custom', name: 'echo' }] },
    { ...declaration, description: 'conflicting namespace' },
  ]) assert.throws(() => dynamicTools([declaration, replacement]), { code: 'invalid_request' })
})

test('later historical declarations update an existing tool while explicit top-level tools take precedence', () => {
  const old = { type: 'namespace', name: 'functions', description: 'old', tools: [{ type: 'function', name: 'wait',
    description: 'old documentation', parameters: { type: 'object', properties: { id: { type: 'string' } } } }] }
  const newer = { ...old, description: 'new', tools: [{ ...old.tools[0], description: 'new documentation',
    parameters: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } } } }] }
  const history = [{ type: 'additional_tools', tools: [old] }, input[0], { type: 'additional_tools', tools: [newer] }, input[0]]
  const copy = structuredClone(history)
  const updated = normalizeAppServerRequest({ model: 'test', input: history })
  assert.deepEqual(updated.tools.specs, dynamicTools([newer]).specs)
  assert.deepEqual(updated.items, [input[0], input[0]])
  const explicit = normalizeAppServerRequest({ model: 'test', input: history, tools: [old] })
  assert.deepEqual(explicit.tools.specs, dynamicTools([old]).specs)
  assert.deepEqual(history, copy)
})

test('a historical custom tool definition can be revised without corrupting its older raw call', () => {
  const custom = { type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec', description: 'before' }] }
  const newer = { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'exec', parameters: { type: 'object', properties: { command: { type: 'string' } } } }] }
  const call = { type: 'custom_tool_call', name: 'exec', namespace: 'functions', call_id: 'old-call', input: 'opaque raw input' }
  const result = normalizeAppServerRequest({ model: 'test', input: [{ type: 'additional_tools', tools: [custom] }, call,
    { type: 'custom_tool_call_output', call_id: 'old-call', output: 'done' }, { type: 'additional_tools', tools: [newer] }, input[0]] })
  const official = result.tools.toOfficial(call)
  assert.equal(official.type, 'function_call');assert.equal(official.arguments, '{"input":"opaque raw input"}')
  assert.equal(official.call_id, 'old-call')
  assert.deepEqual(result.tools.specs, dynamicTools([newer]).specs)
})

test('deferred top-level functions use a private namespace while returning the original name', () => {
  const tools = dynamicTools([{ type: 'function', name: 'mcp__lazy', defer_loading: true },
    { type: 'namespace', name: 'client_deferred', tools: [{ type: 'function', name: 'existing' }] }])
  const spec = tools.specs[0]
  assert.equal(spec.type, 'namespace'); assert.notEqual(spec.name, 'client_deferred')
  assert.equal(spec.tools[0].deferLoading, true)
  const call = { type: 'function_call', namespace: spec.name, name: spec.tools[0].name, call_id: 'lazy', arguments: '{}' }
  const client = tools.toClient(call)
  assert.equal(client.name, 'mcp__lazy'); assert.equal(client.namespace, undefined)
  assert.deepEqual(tools.toOfficial(client), call)
})

test('flat tools cannot accidentally invoke the official command, patch, planning, or collaboration handlers', () => {
  const names = ['exec', 'wait', 'exec_command', 'write_stdin', 'apply_patch', 'view_image', 'update_plan',
    'request_user_input', 'request_user_input_async', 'request_permissions', 'spawn_agent', 'send_message', 'followup_task', 'wait_agent']
  const tools = dynamicTools(names.map((name) => ({ type: 'function', name })))
  for (let i = 0; i < names.length; i++) {
    assert.notEqual(tools.specs[i].name, names[i])
    const wire = { type: 'function_call', name: tools.specs[i].name, call_id: `call-${i}`, arguments: '{}' }
    const client = tools.toClient(wire)
    assert.equal(client.name, names[i]); assert.deepEqual(tools.toOfficial(client), wire)
  }
})

test('distinct caller tools remain distinct when official code mode flattens namespace identifiers', () => {
  const declarations = [{ type: 'namespace', name: 'a_', tools: [{ type: 'function', name: 'b' }] },
    { type: 'namespace', name: 'a', tools: [{ type: 'function', name: '_b' }] },
    { type: 'function', name: 'a_b' }]
  const tools = dynamicTools(declarations)
  const flat = (namespace, name) => !namespace ? name : namespace.endsWith('_') || name.startsWith('_') ? namespace + name : `${namespace}__${name}`
  const names = tools.specs.map((spec) => spec.type === 'namespace' ? flat(spec.name, spec.tools[0].name) : spec.name)
  assert.equal(new Set(names).size, 3)
  for (let i = 0; i < declarations.length; i++) {
    const spec = tools.specs[i], tool = spec.type === 'namespace' ? spec.tools[0] : spec
    const wire = { type: 'function_call', name: tool.name, ...(spec.type === 'namespace' ? { namespace: spec.name } : {}), arguments: '{}', call_id: `${i}` }
    const client = tools.toClient(wire)
    assert.equal(client.name, declarations[i].type === 'namespace' ? declarations[i].tools[0].name : declarations[i].name)
    assert.deepEqual(tools.toOfficial(client), wire)
  }
})
test('unsupported request controls are filtered while supported options keep their meaning', () => {
  const supported = { model: 'test', input, instructions: 'keep this', reasoning: { effort: 'high', summary: 'auto' },
    text: { format: { type: 'json_schema', schema: { type: 'object', properties: {} } } }, service_tier: 'fast' }
  const baseline = normalizeAppServerRequest(supported)
  const result = normalizeAppServerRequest({ ...supported, temperature: 0, max_output_tokens: 16, top_p: 0.5,
    tool_choice: 'required', parallel_tool_calls: false, metadata: { ignored: true } })
  assert.deepEqual({ ...result, tools: result.tools.specs }, { ...baseline, tools: baseline.tools.specs })
  const noFormat = normalizeAppServerRequest({ model: 'test', input, text: { format: { type: 'json_object' } } })
  assert.equal(noFormat.outputSchema, undefined)
  assert.deepEqual(normalizeAppServerRequest({ model: 'test', input, tools: [{ type: 'function', name: 'echo' }], tool_choice: 'none' }).tools.specs, [])
})
test('malformed supported input still fails explicitly', () => {
  assert.throws(() => normalizeAppServerRequest({ model: 'test', input: [null] }), { code: 'invalid_request' })
  assert.throws(() => normalizeAppServerRequest({ model: 'test', input: [{ role: 'invalid', content: 'x' }] }), { code: 'invalid_request' })
  assert.throws(() => toolOutputContent({ output: [{ type: 'input_image', image_url: 'file:///auth.json' }] }), { code: 'invalid_request' })
  assert.deepEqual(toolOutputContent({ output: [{ type: 'input_text', text: 'ok' }, { type: 'input_image', image_url: 'https://example.test/img' }] }),
    [{ type: 'inputText', text: 'ok' }, { type: 'inputImage', imageUrl: 'https://example.test/img' }])
})
test('history keeps opaque reasoning and refuses rewritten prefixes', () => {
  const reasoning = { type: 'reasoning', encrypted_content: 'opaque', summary: [] }
  const old = [...input, reasoning]
  assert.deepEqual(historyDelta(old, [...old, ...input]), input)
  assert.throws(() => historyDelta(old, [{ ...input[0], content: 'changed' }, reasoning, ...input]), { code: 'codex_history_mismatch' })
  const r = normalizeAppServerRequest({ model: 'test', input: [...old, ...input] })
  assert.deepEqual(r.items[1], reasoning)
  const assistant = { type: 'message', id: 'generated', role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text: 'answer', annotations: [] }] }
  const chatHistory = [...input, reasoning, assistant]
  assert.deepEqual(historyDelta(chatHistory, [...input, { type: 'message', role: 'assistant', content: 'answer' }, ...input], 'openai.chat'), input)
  assert.equal(chatHistory[1].encrypted_content, 'opaque', 'projection must keep reasoning in the official history')
})

test('reasoning optional empty fields and JSON key order do not break full-history continuation', () => {
  const old = [...input, { type: 'reasoning', id: 'r', summary: [], encrypted_content: 'opaque' },
    { type: 'function_call', name: 'echo', call_id: 'c', arguments: '{"a":1,"b":2}' }]
  const incoming = [...input, { type: 'reasoning', id: 'r', content: [], summary: [], encrypted_content: 'opaque' },
    { type: 'function_call', name: 'echo', call_id: 'c', arguments: '{"b":2,"a":1}' }, input[0]]
  assert.deepEqual(historyDelta(old, incoming), input)
  assert.throws(() => historyDelta(old, [...incoming.slice(0, 1), { ...incoming[1], encrypted_content: 'different' }, ...incoming.slice(2)]), { code: 'codex_history_mismatch' })
})

test('historical calls to removed tools remain historical data and never require a new executable declaration', () => {
  const tools = dynamicTools([{ type: 'function', name: 'current' }])
  for (const call of [{ type: 'function_call', namespace: 'retired', name: 'old', call_id: 'c1', arguments: '{}' },
    { type: 'custom_tool_call', namespace: 'functions', name: 'old_custom', call_id: 'c2', input: 'raw old call' }])
    assert.deepEqual(tools.toOfficial(call), call)
  const output = { type: 'custom_tool_call_output', call_id: 'c2', output: 'old raw result' }
  assert.deepEqual(tools.toOfficial(output), output)
  assert.equal(tools.specs.length, 1)
})

test('injected history omits ordinary IDs but preserves the original identity of encrypted reasoning', () => {
  const tools=dynamicTools([{type:'namespace',name:'functions',tools:[{type:'custom',name:'exec'}]}])
  const items=[{type:'message',id:'client-msg',role:'assistant',content:[{type:'output_text',text:'answer',id:'nested-data'}]},
    {type:'reasoning',id:'rs_original-server-id',summary:[],encrypted_content:'opaque'},
    {type:'custom_tool_call',id:'client-call',name:'exec',namespace:'functions',call_id:'pair-1',input:'raw'},
    {type:'custom_tool_call_output',id:'client-output',call_id:'pair-1',output:'result'},
    {type:'function_call',id:'retired-item',name:'retired',call_id:'pair-2',arguments:'{"id":"business-id"}'}]
  const original=structuredClone(items),mapped=items.map(item=>tools.toOfficial(item))
  assert.ok(mapped.every(item=>item.type === 'reasoning' ? item.id === 'rs_original-server-id' : !Object.hasOwn(item,'id')))
  assert.equal(mapped[0].content[0].id,'nested-data');assert.equal(mapped[1].encrypted_content,'opaque')
  assert.equal(mapped[2].call_id,'pair-1');assert.equal(mapped[3].call_id,'pair-1')
  assert.equal(mapped[4].arguments,'{"id":"business-id"}')
  assert.deepEqual(items,original)
})

test('encrypted compaction IDs stay bound while unencrypted reasoning IDs are removed and missing IDs are not invented', () => {
  const tools = dynamicTools([])
  const encrypted = { type: 'compaction', id: 'cmp_server-original', encrypted_content: 'opaque-compaction' }
  assert.deepEqual(tools.toOfficial(encrypted), encrypted)
  const plain = { type: 'reasoning', id: 'client-plain', summary: [] }
  assert.deepEqual(tools.toOfficial(plain), { type: 'reasoning', summary: [] })
  const missing = { type: 'reasoning', encrypted_content: 'legacy-without-id', summary: [] }
  assert.deepEqual(tools.toOfficial(missing), missing)
})
