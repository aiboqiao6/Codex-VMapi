import test from 'node:test'
import assert from 'node:assert/strict'
import { toCodexResponses } from '../../src/lib/protocol/codex-convert.mjs'
import { reasoningEffortOf } from '../../src/lib/protocol/log-fields.mjs'
import { normalizeAppServerRequest, userInput, toolOutputContent } from '../../src/lib/transport/codex-app-server-contract.mjs'

const model = 'gpt-6.3-astra'
const audio = 'data:audio/wav;base64,UklGRg=='
const message = content => ({ role: 'user', content })
const convert = (protocol, fields) => toCodexResponses('openai.' + protocol, { model, ...fields }).body
test('Astra Persistent is retained through both public formats, logs and turn input', () => {
  for (const body of [
    convert('chat', { reasoning_effort: 'Persistent', messages: [message([
      { type: 'text', text: 'listen' }, { type: 'input_audio', input_audio: { format: 'wav', data: 'UklGRg==' } },
    ])] }),
    convert('responses', { reasoning: { effort: 'persistent' }, input: [message([
      { type: 'input_text', text: 'listen' }, { type: 'input_audio', audio_url: audio },
    ])] }),
  ]) {
    assert.equal(reasoningEffortOf(body), 'persistent')
    const normalized = normalizeAppServerRequest(body)
    assert.equal(normalized.effort, 'persistent')
    assert.deepEqual(userInput(normalized.items[0]), [
      { type: 'text', text: 'listen', textElements: [] }, { type: 'audio', url: audio },
    ])
  }
})
test('audio in tool output uses the dynamic tool RPC, file references use user input only', () => {
  assert.deepEqual(toolOutputContent({ output: [{ type: 'input_audio', audio_url: audio }] }), [{ type: 'inputAudio', audioUrl: audio }])
  const item = message([{ type: 'input_audio', file_id: 'file-example' }])
  assert.deepEqual(userInput({ type: 'message', ...item }), [{ type: 'audio', fileId: 'file-example' }])
  for (const audio_url of ['file:///etc/passwd', 'data:audio/wav;base64,!!', null, 23]) {
    assert.throws(() => userInput({ type: 'message', ...message([{ type: 'input_audio', audio_url }]) }), { status: 400 })
  }
})

import { prepareAstraMedia } from '../../src/lib/protocol/astra-media.mjs'
test('video stays in order, supplies timestamped frames and a native audio track before admission', async () => {
  const body = convert('chat', { messages: [message([
    { type: 'video_url', video_url: { url: 'data:video/mp4;base64,QUJD' } }, { type: 'text', text: 'Describe' },
  ])] })
  const result = await prepareAstraMedia(body, { decode: async bytes => {
    assert.equal(bytes.toString(), 'ABC')
    return { frames: [{ time: 0, jpeg: 'QUJD' }, { time: 1.25, jpeg: 'REVG' }], audio: 'UklGRg==' }
  } })
  const normalized = normalizeAppServerRequest(result)
  const parts = userInput(normalized.items[0])
  assert.deepEqual(parts.map(p => p.type), ['text','image','text','image','audio','text'])
  assert.match(parts[2].text, /1.25/)
  assert.equal(parts[4].url, audio)
  assert.equal(parts[5].text, 'Describe')
  assert.equal(body.input[0].content[0].type, 'input_video')
})
test('refuses remote video, malformed media and other models before dispatch', async () => {
  for (const video_url of ['file:///tmp/demo', 'https://127.0.0.1/', 'data:video/mp4;base64,!bad', 42]) {
    await assert.rejects(prepareAstraMedia({ model, input: [message([{ type:'input_video', video_url }])] }), { status: 400 })
  }
  await assert.rejects(prepareAstraMedia({ model: 'other', input: [message([{ type:'input_audio', audio_url:audio }])] }), { status:400 })
})

test('official 0.177.3 Persistent metadata survives the disabled wire placeholder and identity stripping', () => {
  const fields = {
    model, reasoning: { effort: 'disabled', context: 'all_turns' },
    client_metadata: { 'x-codex-turn-metadata': JSON.stringify({model, reasoning_effort: 'persistent'}) },
    input: [message('go'), { type: 'configuration_update', reasoning: { effort: 'disabled' } }],
  }
  const result = convert('responses', fields)
  assert.equal(result.reasoning.effort, 'persistent')
  assert.equal(result.client_metadata, undefined)
  assert.equal(reasoningEffortOf(fields), 'persistent')
  assert.deepEqual(normalizeAppServerRequest(result).items, [{ ...message('go'), type: 'message' }])
  assert.equal(convert('responses', { ...fields, reasoning: {effort:'high'} }).reasoning.effort, 'high')
  assert.notEqual(convert('responses', { ...fields, client_metadata: { 'x-codex-turn-metadata':'invalid' } }).reasoning.effort, 'persistent')
})

test('Astra Responses Lite omits ambiguous tool effort without altering explicit settings or new prompts', () => {
  const output = { type: 'custom_tool_call_output', call_id: 'a', output: 'ok' }
  const reasoning = { effort: 'disabled', summary: 'auto', context: 'all_turns' }
  const fields = { reasoning, input: [output], previous_response_id: 'resp_1' }
  assert.deepEqual(convert('responses', fields).reasoning, { summary: 'auto', context: 'all_turns' })
  assert.equal(reasoning.effort, 'disabled')
  for (const tail of [
    [message('queued')],
    [{ type: 'additional_tools', tools: [] }, { role: 'developer', content: 'context' }, message('queued')],
    [{ type: 'configuration_update', reasoning: { effort: 'disabled' } }],
  ]) {
    const body = convert('responses', { ...fields, input: [output, ...tail] })
    assert.equal(body.reasoning.effort, undefined)
    assert.deepEqual(body.input, [output, ...tail.filter(item => item.type !== 'configuration_update')])
  }
  const fresh = [output, { role: 'assistant', content: 'done' }, message('new')]
  assert.equal(convert('responses', { reasoning, input: fresh }).reasoning.effort, 'medium')
  assert.equal(convert('responses', { ...fields, model: 'other' }).reasoning.effort, 'medium')
  assert.equal(convert('responses', { ...fields, reasoning: { effort: 'medium' } }).reasoning.effort, 'medium')
})

test('Ultra survives Chat, Responses and official xhigh metadata without changing ordinary xhigh', () => {
  const fields = { model, reasoning: { effort: 'xhigh', context: 'all_turns' }, input: [message('task')],
    client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ model, reasoning_effort: 'ultra' }) } }
  for (const body of [
    convert('chat', { reasoning_effort: 'Ultra', messages: [message('task')] }),
    convert('responses', { reasoning: { effort: 'ultra' }, input: fields.input }),
    convert('responses', fields),
  ]) {
    assert.equal(normalizeAppServerRequest(body).effort, 'ultra')
    assert.equal(body.client_metadata, undefined)
    assert.equal(reasoningEffortOf(body), 'ultra')
  }
  assert.equal(reasoningEffortOf(fields), 'ultra')
  for (const metadata of [undefined, '{', JSON.stringify({ model: 'other', reasoning_effort: 'ultra' })]) {
    assert.equal(convert('responses', { ...fields, client_metadata: { 'x-codex-turn-metadata': metadata } }).reasoning.effort, 'xhigh')
  }
  assert.equal(convert('responses', { ...fields, reasoning: { effort: 'low' } }).reasoning.effort, 'low')
})

test('agent messages retain original opaque parts and identity when injected into the official client', () => {
  const agent = { type: 'agent_message', id: 'amsg_mock', author: '/root', recipient: '/root/test',
    content: [{ type: 'input_text', text: 'Message Type: NEW_TASK' }, { type: 'encrypted_content', encrypted_content: 'opaque' }] }
  const req = normalizeAppServerRequest({ model, input: [agent] })
  assert.deepEqual(req.tools.toOfficial(req.items[0]), agent)
  for (const invalid of [{ author: null }, { recipient: '' }, { content: [] }, { content: [{ type: 'encrypted_content' }] }])
    assert.throws(() => normalizeAppServerRequest({ model, input: [{ ...agent, ...invalid }] }), { code: 'invalid_request' })
})
