import test from 'node:test'
import assert from 'node:assert/strict'
import { startGateway, api } from '../harness.mjs'

test('removed Claude, pricing and balance APIs return 404; OpenAI model configuration remains', async () => {
  const gw = await startGateway()
  try {
    for (const [method, route] of [
      ['GET', '/api/panel/pricing'],
      ['POST', '/api/panel/pricing/sync'],
      ['GET', '/api/panel/billing'],
      ['GET', '/admin/billing'],
      ['GET', '/api/panel/redeem-codes'],
      ['POST', '/api/panel/redeem'],
      ['POST', '/api/panel/users/1/balance'],
      ['GET', '/api/panel/anthropic'],
      ['GET', '/api/panel/vms/vm-sim-01/claude-reset/query'],
      ['POST', '/api/panel/vms/vm-sim-01/claude-reset/redeem'],
      ['GET', '/api/panel/vms/vm-sim-01/official-cc-bootstrap'],
      ['POST', '/v1/messages'],
    ]) {
      const res = await api(gw, method, route, method === 'POST' ? {} : undefined)
      assert.equal(res.status, 404, `${method} ${route} still exists (${res.status})`)
    }
    const models = await api(gw, 'GET', '/v1/models')
    assert.equal(models.status, 200)
    assert.ok(models.json.data.every((model) => !/^claude|anthropic/i.test(model.id)))
    const claudePolicy = await api(gw, 'GET', '/api/panel/model-policy?platform=anthropic')
    assert.equal(claudePolicy.status, 404)
    const policy = await api(gw, 'GET', '/api/panel/model-policy?platform=openai')
    assert.equal(policy.status, 200)
  } finally {
    await gw.stop()
  }
})
