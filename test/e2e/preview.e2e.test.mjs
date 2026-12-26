import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pickFreePort, REPO_ROOT } from '../harness.mjs'

test('preview serves an isolated console and refuses inference', { timeout: 15000 }, async (t) => {
  const port = await pickFreePort()
  const child = spawn(process.execPath, ['scripts/preview.mjs'], {
    cwd: REPO_ROOT, env: { ...process.env, VMAPI_PREVIEW_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    }
  })
  const base = 'http://127.0.0.1:' + port
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  let ready
  for (let n = 0; n < 100 && child.exitCode === null; n++) {
    ready = await fetch(base + '/health').catch(() => null)
    if (ready) break
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
  assert.equal(ready?.status, 200)
  const health = await ready.json()
  assert.equal(health.service, 'Codex-VMapi')
  assert.equal(health.limitations.migration_mode, 'standby')
  assert.match(await (await fetch(base + '/console')).text(), /Codex-VMapi/)
  const password = output.match(/临时密码\s+(\S+)/)?.[1]
  assert.ok(password)
  const login = await fetch(base + '/api/panel/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  })
  assert.equal(login.status, 200)
  assert.equal((await fetch(base + '/v1/responses', { method: 'POST' })).status, 503)
})
