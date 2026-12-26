import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startGateway, api } from '../harness.mjs'

test('provider details persist and quota queries are authenticated, read-only and mask secrets', async (t) => {
  const requests = []
  const upstream = http.createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/v1/usage' || req.url === '/alternate/v1/usage') res.end(JSON.stringify({ remaining: 9, quota: { used: 1, limit: 10 } }))
    else if (req.url === '/api/user/self')
      res.end(JSON.stringify({ success: true, data: { quota: 1000000, used_quota: 500000 } }))
    else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const gw = await startGateway()
  t.after(() => gw.stop())
  const base = 'http://127.0.0.1:' + upstream.address().port
  const create = await api(gw, 'POST', '/api/panel/api-endpoints', {
    body: {
      kind: 'custom',
      name: 'Provider fixture',
      website_url: 'https://example.invalid/pricing',
      base_url: base + '/v1',
      usage_query: { enabled: true, template: 'sub2api' },
      api_key_entries: [{ api_key: 'inference-fixture-key' }],
    },
  })
  assert.equal(create.status, 201, create.text)
  const id = create.json.item.id
  const query = await api(gw, 'POST', '/api/panel/api-endpoints/' + id + '/usage', { body: {} })
  assert.equal(query.status, 200, query.text)
  assert.equal(query.json.result.remaining, 9)
  assert.equal(requests.at(-1).headers.authorization, 'Bearer inference-fixture-key')
  const changedBase = await api(gw, 'POST', '/api/panel/api-endpoints/query-usage', {body:{endpoint_id:id,base_url:base+'/alternate/v1'}})
  assert.equal(changedBase.status,200,changedBase.text)
  assert.equal(requests.at(-1).path,'/alternate/v1/usage')
  const preview = await api(gw, 'POST', '/api/panel/api-endpoints/query-usage', {
    body: {
      endpoint_id: id,
      usage_query: { enabled: true, template: 'newapi', api_key: 'separate-query-token', user_id: '12' },
    },
  })
  assert.equal(preview.status, 200, preview.text)
  assert.equal(preview.json.result.remaining, 2)
  assert.equal(requests.at(-1).headers['new-api-user'], '12')
  const save = await api(gw, 'PATCH', '/api/panel/api-endpoints/' + id, {
    body: { usage_query: { enabled: true, template: 'newapi', api_key: 'separate-query-token', user_id: '12' } },
  })
  assert.equal(save.status, 200, save.text)
  assert.ok(!save.text.includes('separate-query-token'))
  await api(gw, 'PATCH', '/api/panel/api-endpoints/' + id, {
    body: { name: 'Edited provider', usage_query: { api_key: '' } },
  })
  await api(gw, 'POST', '/api/panel/api-endpoints/' + id + '/usage', { body: {} })
  assert.equal(requests.at(-1).headers.authorization, 'Bearer separate-query-token')
  const listing = await api(gw, 'GET', '/api/panel/api-endpoints')
  assert.equal(listing.json.provider_details_version, 1)
  assert.equal(listing.json.items[0].website_url, 'https://example.invalid/pricing')
  assert.equal(listing.json.items[0].usage_query.has_api_key, true)
  assert.ok(!listing.text.includes('separate-query-token'))
  assert.ok(!listing.text.includes('inference-fixture-key'))
  assert.equal(listing.json.items[0].disabled, false)
  assert.equal(listing.json.items[0].api_key_entries[0].cooldown_until, null)
  const invalid = await api(gw, 'POST', '/api/panel/api-endpoints/query-usage', {
    body: { endpoint_id: id, usage_query: { template: 'script' } },
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.json.error.code, 'invalid_usage_query')
  const missing = await api(gw, 'POST', '/api/panel/api-endpoints/no-such-provider/usage', { body: {} })
  assert.equal(missing.status, 404)
  const unauth = await fetch(gw.baseUrl + '/api/panel/api-endpoints/' + id + '/usage', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(unauth.status, 401)
})
