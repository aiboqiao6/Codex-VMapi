import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { drainHttpServer } from '../../src/lib/http/drain-server.mjs'

test('closing the controller waits for the existing response instead of truncating it', async () => {
  let started
  const entered = new Promise((resolve) => { started = resolve })
  const server = http.createServer((_req, res) => {
    started()
    setTimeout(() => res.end('completed before shutdown'), 40)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const request = fetch(`http://127.0.0.1:${server.address().port}`).then((res) => res.text())
  await entered
  const drained = drainHttpServer(server, { timeoutMs: 500 })
  assert.equal(await request, 'completed before shutdown')
  assert.equal(await drained, true)
})

test('an unresponsive request has a bounded shutdown deadline', async () => {
  let started
  const entered = new Promise((resolve) => { started = resolve })
  const server = http.createServer((_req, res) => { res.write('pending'); started() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const request = fetch(`http://127.0.0.1:${server.address().port}`).then((res) => res.text()).catch(() => null)
  await entered
  assert.equal(await drainHttpServer(server, { timeoutMs: 50 }), false)
  await request
})
