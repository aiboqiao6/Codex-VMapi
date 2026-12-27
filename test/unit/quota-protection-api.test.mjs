import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { api, startGateway } from '../harness.mjs'

test('panel quota settings survive reload, partial edits and invalid requests', async t => {
  const env = { KIN_KERNEL_BIN: process.execPath }
  let gw = await startGateway({ env })
  const project = gw.project
  t.after(async () => {
    await gw.stop()
    fs.rmSync(project, { recursive: true, force: true })
  })
  const path = '/api/panel/routing'
  const get = async () => (await api(gw, 'GET', path)).json.data.codex.quota
  const save = quota => api(gw, 'PUT', path, { body: { codex: { quota } } })
  const initial = await get()
  assert.equal(initial.reset_threshold_percent, 70)
  const edited = {
    login_protection_enabled: false, login_protection_minutes: 40,
    reset_protection_enabled: false, reset_protection_minutes: 90, reset_threshold_percent: 65,
    weekly_credits_enabled: false, credit_cache_minutes: 7,
    near_limit_points: 8, near_limit_concurrency: 2,
    quota_cache_seconds: 66, sync_interval_seconds: 120, rate_limit_seconds: 80,
    limit_5h: 0.9, limit_7d: 0.95,
  }
  assert.equal((await save(edited)).status, 200)
  assert.deepEqual(await get(), { ...initial, ...edited })
  assert.equal((await save({ reset_protection_enabled: true })).status, 200)
  assert.equal((await save({ limit_5h: 0.99, rate_limit_seconds: 33 })).status, 400)
  await gw.stop()
  gw = await startGateway({ env, project })
  assert.deepEqual(await get(), { ...initial, ...edited, reset_protection_enabled: true })
})
