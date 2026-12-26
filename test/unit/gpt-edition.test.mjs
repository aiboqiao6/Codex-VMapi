import test from 'node:test'
import assert from 'node:assert/strict'
import { managementPayload, removedFeaturePath } from '../../src/lib/core/gpt-edition.mjs'

test('management payloads keep usage estimates and remove billing/balance controls', () => {
  assert.deepEqual(
    managementPayload({
      total_cost: 4,
      currency: 'USD',
      balance: 100,
      requests: 2,
      tokens_in: 50,
      usage: { totalActualCost: 5, today: { requests: 1 } },
      credits: { balance: '42', has_credits: true },
      body: { user_tool_result: { cost: 15 } },
    }),
    {
      total_cost: 4,
      requests: 2,
      tokens_in: 50,
      usage: { today: { requests: 1 } },
      credits: { balance: '42', has_credits: true },
      body: { user_tool_result: { cost: 15 } },
    },
  )
})

test('removed features have no legacy aliases; GPT quota/reset/search/image paths remain', () => {
  for (const path of [
    '/api/panel/pricing',
    '/admin/billing',
    '/api/panel/vms/vm-01/claude-reset/redeem',
  ])
    assert.equal(removedFeaturePath(path), true)
  for (const path of [
    '/v1/messages',
    '/messages',
    '/v1/messages/count_tokens',
    '/api/panel/vms/vm-01/oauth/credential',
    '/v1/responses',
    '/v1/images/generations',
    '/v1/alpha/search',
    '/api/panel/vms/vm-01/openai-quota/reset',
  ])
    assert.equal(removedFeaturePath(path), false)
})
