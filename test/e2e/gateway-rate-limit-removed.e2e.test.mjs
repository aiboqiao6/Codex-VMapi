import test from 'node:test'
import assert from 'node:assert/strict'
import { startGateway, api } from '../harness.mjs'

const options = { env: { KIN_RATE_CAP: '1', KIN_RATE_REFILL: '0' } }

test('authenticated master requests are not throttled by the legacy gateway bucket', async t => {
  const gw = await startGateway(options)
  t.after(() => gw.stop())
  for (let i = 0; i < 6; i++) {
    const result = await api(gw, 'GET', '/api/panel/api-keys')
    assert.equal(result.status, 200, result.text)
  }
  const invalid = await api(gw, 'GET', '/api/panel/api-keys', { headers: { authorization: 'Bearer invalid-test-key' } })
  assert.equal(invalid.status, 401)
})

test('panel polling does not exhaust a per-user gateway bucket', async t => {
  const gw = await startGateway(options)
  t.after(() => gw.stop())
  const login = await api(gw, 'POST', '/api/panel/login', { body: { username: 'admin', password: 'testpass' } })
  assert.equal(login.status, 200, login.text)
  const token = login.json.token || login.json.data?.token
  assert.ok(token, 'Panel login must issue a session token')
  for (let i = 0; i < 6; i++) {
    const result = await api(gw, 'GET', '/api/panel/api-keys', { headers: { authorization: 'Bearer ' + token } })
    assert.equal(result.status, 200, result.text)
  }
})

test('managed keys are not throttled by the legacy gateway bucket', async t => {
  const gw = await startGateway(options)
  t.after(() => gw.stop())
  const created = await api(gw, 'POST', '/api/panel/api-keys', { body: { name: 'unlimited-gateway', rpm: 0 } })
  assert.equal(created.status, 201, created.text)
  for (let i = 0; i < 6; i++) {
    const result = await api(gw, 'GET', '/v1/models', { headers: { authorization: 'Bearer ' + created.json.item.key } })
    assert.equal(result.status, 200, result.text)
  }
})
