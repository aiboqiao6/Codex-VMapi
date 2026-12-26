import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mergeModelLists,
  parseUpstreamModels,
  resolvePreset,
  messagesUrl,
  chatCompletionsUrl,
  responsesUrl,
} from '../../src/lib/pool/api-presets.mjs'

test('official presets lock url; custom keeps typed url', () => {
  assert.throws(() => resolvePreset('claude', {}), {code:'unsupported_platform'})
  assert.equal(resolvePreset('openai', { base_url: 'https://ignore.example' }).base_url, 'https://api.openai.com')
  assert.equal(resolvePreset('custom', { base_url: 'https://or.example/v1/' }).base_url, 'https://or.example')
})

test('parse anthropic and openai model lists', () => {
  assert.throws(() => parseUpstreamModels({data:[]}, 'anthropic'), {code:'unsupported_platform'})
  const o = parseUpstreamModels(
    {
      data: [{ id: 'gpt-4o' }, { id: 'whisper-1' }, { id: 'text-embedding-3-small' }],
    },
    'openai',
  )
  assert.deepEqual(
    o.map((m) => m.name),
    ['gpt-4o'],
  )
})

test('merge keeps existing alias', () => {
  const merged = mergeModelLists([{ name: 'gpt-4o', alias: 'gpt' }], [{ name: 'gpt-4o' }, { name: 'gpt-4.1' }])
  assert.equal(merged.find((m) => m.name === 'gpt-4o').alias, 'gpt')
  assert.ok(merged.find((m) => m.name === 'gpt-4.1'))
})

test('official outbound paths', () => {
  assert.throws(() => messagesUrl('https://api.anthropic.com/'), {code:'unsupported_platform'})
  assert.equal(chatCompletionsUrl('https://api.openai.com'), 'https://api.openai.com/v1/chat/completions')
  assert.equal(responsesUrl('https://api.openai.com/'), 'https://api.openai.com/v1/responses')
})
