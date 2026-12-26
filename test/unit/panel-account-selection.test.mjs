import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildVmList } from '../../src/lib/admin/panel-api.mjs'

test('real panel account list retains native backend so credentialed accounts remain selectable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-selection-'))
  t.after(() => fs.rmSync(root, {recursive:true,force:true}))
  const authDir = path.join(root,'vms/vm-01/codex-native-home')
  fs.mkdirSync(authDir,{recursive:true})
  fs.writeFileSync(path.join(root,'vms/vm-01.json'), JSON.stringify({id:'vm-01',platform:'openai',family:'codex',codex_backend:'official_native',status:'stopped'}))
  fs.writeFileSync(path.join(authDir,'auth.json'),JSON.stringify({tokens:{access_token:'fixture-access',refresh_token:'fixture-refresh',account_id:'fixture-account'}}))
  const result = await buildVmList({cfg:{paths:{project:root}},routingConfig:{}})
  const vm = result.data.items[0]
  assert.equal(vm.has_token,true)
  assert.equal(vm.codex_backend,'official_native')
  assert.equal(JSON.stringify(result).includes('fixture-access'),false)
})

test('panel distinguishes both quota windows and names account protection separately', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-quota-labels-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const now = Date.now()
  const reset = new Date(now + 60_000).toISOString()
  const previousReset = now - 2 * 3_600_000
  const data = {
    'vm-five': { codex: { extra: { codex_5h_used_percent: 95, codex_5h_reset_at: reset } } },
    'vm-week': { codex: { extra: { codex_7d_used_percent: 100, codex_7d_reset_at: reset } } },
    'vm-protect': { resident_protection: { reached_5h_reset_at: previousReset } },
    'vm-reauthed': { account_health: { status: 'testing', trigger: 'reauthorization', next_test_at: reset } },
  }
  for (const [id, fields] of Object.entries(data)) {
    const dir = path.join(root, 'vms', id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'codex-credentials.json'), JSON.stringify({ accounts: [{ access_token: 'fixture' }] }))
    fs.writeFileSync(path.join(root, 'vms', id + '.json'), JSON.stringify({
      id, family: 'codex', status: 'running', ...fields,
    }))
  }
  const result = await buildVmList({ cfg: { paths: { project: root } }, routingConfig: {} })
  const statuses = Object.fromEntries(result.data.items.map((vm) => [vm.id, vm.availability]))
  assert.equal(statuses['vm-five'].text, '5h 耗尽')
  assert.equal(statuses['vm-week'].text, '7d 耗尽')
  assert.equal(statuses['vm-protect'].text, '账号保护冷却')
  assert.equal(statuses['vm-protect'].reason, 'account_protection_cooldown')
  assert.equal(statuses['vm-protect'].until, previousReset + 5 * 3_600_000)
  assert.equal(statuses['vm-reauthed'].text, '账号保护冷却')
  assert.equal(statuses['vm-reauthed'].until, Date.parse(reset))
  assert.equal(statuses['vm-reauthed'].accept, false)
})
