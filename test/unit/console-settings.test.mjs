import test from 'node:test'
import assert from 'node:assert/strict'
import { consoleSettings, validateConsoleSettingsPatch } from '../../src/lib/core/console-settings.mjs'
import { systemPromptSettings, validateGatewaySettingsPatch, applyProviderSystemPrompt } from '../../src/lib/core/gateway-settings.mjs'

test('console and supplier settings default safely and reject invalid writes', () => {
  assert.equal(consoleSettings().providers.test_timeout_seconds,120)
  assert.equal(consoleSettings({console:{account_refresh_seconds:0}}).console.account_refresh_seconds,0)
  for(const patch of [{providers:{test_timeout_seconds:0}},{providers:{test_timeout_seconds:'60'}},{providers:{cooldown:true}},{console:{account_refresh_seconds:NaN}},{console:[]}])
    assert.throws(()=>validateConsoleSettingsPatch(patch),TypeError)
  validateConsoleSettingsPatch({providers:{request_timeout_seconds:1800,test_max_output_tokens:2048}})
})

test('system prompt is opt-in, validated and preserves caller instructions and tool history', () => {
  const body = { instructions: 'Caller permissions', input: [{ type: 'function_call_output', call_id: 'a', output: 'ok' }], tools: [{ type: 'function', name: 'echo' }] }
  assert.deepEqual(systemPromptSettings(), { enabled: false, text: '' })
  assert.equal(applyProviderSystemPrompt(body, 'openai.responses', {}), body)
  const routing = { system_prompt: { enabled: true, text: 'Use concise language.' } }
  const out = applyProviderSystemPrompt(body, 'openai.responses', routing)
  assert.equal(out.instructions, 'Caller permissions\n\nUse concise language.')
  assert.equal(body.instructions, 'Caller permissions')
  assert.deepEqual(out.tools, body.tools)
  assert.deepEqual(out.input, body.input)
  const chat = { messages: [{ role: 'system', content: 'Caller permissions' }, { role: 'user', content: 'hello' }] }
  const result = applyProviderSystemPrompt(chat, 'openai.chat', routing)
  assert.deepEqual(result.messages.slice(0, 2), [chat.messages[0], { role: 'system', content: 'Use concise language.' }])
})

test('request policy rejects invalid settings before persistence', () => {
  validateGatewaySettingsPatch({ logging: { mode: 'debug' } }, { logging: { retain_days: 1 } })
  assert.throws(() => validateGatewaySettingsPatch({ logging: { debug_retain_days: 3 } }, { logging: { retain_days: 1 } }), TypeError)
  for (const patch of [
    { system_prompt: { enabled: 'yes' } }, { system_prompt: { text: 'x'.repeat(64001) } },
    { system_prompt: { replace: true } }, { failover: { max_total_attempts: 0 } },
    { failover: { max_same_account_retries: '3' } }, { pool: { fallback_wait_timeout_ms: null } },
  ]) assert.throws(() => validateGatewaySettingsPatch(patch), TypeError)
  validateGatewaySettingsPatch({ system_prompt: { enabled: true, text: '' }, failover: { max_total_attempts: 12, max_account_switches: 0 }, pool: { fallback_wait_timeout_ms: 30000 } })
})
