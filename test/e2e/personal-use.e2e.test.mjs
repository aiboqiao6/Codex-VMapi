import assert from 'node:assert/strict'
import test from 'node:test'
import WebSocket from 'ws'
import { api, startGateway } from '../harness.mjs'

test('relay policy applies to inference only, including aliases and WS handshakes', async (t) => {
  const gw = await startGateway()
  t.after(() => gw.stop())
  const headers = { 'user-agent': 'CcManju API/2.0' }
  for (const route of ['messages', 'responses', 'chat/completions', 'completions',
    'alpha/search', 'images/generations', 'images/edits']) {
    for (const prefix of ['/', '/v1/']) {
      const result = await api(gw, 'POST', prefix + route, { headers, body: {} })
      assert.equal(result.status, 403, prefix + route)
      assert.equal(result.json.error.code, 'relay_forbidden')
    }
  }
  for (const other of [{ 'x-sub2api-version': '1' }, { 'user-agent': 'litellm/1 Sub2API/2' },
    { 'New-Api-User': '1' }, { 'user-agent': 'new-api/v1' }]) {
    const response = await api(gw, 'POST', '/v1/responses', { headers: other, body: {} })
    assert.equal(response.json.error.code, 'relay_forbidden')
  }
  for (const path of ['/health', '/api/panel/me']) {
    assert.equal((await api(gw, 'GET', path, { headers })).status, 200)
  }
  const ordinary = await api(gw, 'POST', '/responses', {
    headers: { 'user-agent': 'codex_cli_rs/0.177.3', 'x-request-id': 'sub2api' },
    body: { input: '解释 Sub2API' },
  })
  assert.notEqual(ordinary.json?.error?.code, 'relay_forbidden')
  for (const path of ['/responses', '/v1/responses']) {
    const result = await new Promise((resolve, reject) => {
      const ws = new WebSocket(gw.baseUrl.replace('http:', 'ws:') + path, {
        headers: { ...headers, authorization: 'Bearer ' + gw.apiKey }, handshakeTimeout: 5000,
      })
      ws.once('open', () => { ws.close(); reject(new Error('relay accepted')) })
      ws.once('error', reject)
      ws.once('unexpected-response', (_req, res) => {
        let text = ''
        res.on('data', (data) => { text += data })
        res.once('end', () => resolve([res.statusCode, text]))
      })
    })
    assert.equal(result[0], 403)
    assert.equal(JSON.parse(result[1]).error.code, 'relay_forbidden')
  }
})
