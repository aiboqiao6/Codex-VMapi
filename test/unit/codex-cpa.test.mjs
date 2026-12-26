import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exportCodexCpa } from '../../src/lib/oauth/codex-cpa.mjs'
import { parseCodexCredentialInput } from '../../src/lib/vm/codex-slot.mjs'
import { importNativeCodexCredential } from '../../src/lib/transport/codex-native-credentials.mjs'

test('CPA export round-trips current native credentials and expiry without changing the account', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'codex-cpa-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const vm={id:'vm-99',platform:'openai',family:'codex',codex_backend:'official_native',status:'running'}
  const home=path.join(root,'vms/vm-99/codex-native-home')
  fs.mkdirSync(home,{recursive:true})
  fs.writeFileSync(path.join(root,'vms/vm-99.json'),JSON.stringify(vm))
  const exp=1900000000
  const access='header.'+Buffer.from(JSON.stringify({exp})).toString('base64url')+'.fake'
  const original=JSON.stringify({tokens:{access_token:access,refresh_token:'fake-rt',id_token:'fake-id',account_id:'acct-99'},last_refresh:'2026-11-07T00:00:00Z'})
  fs.writeFileSync(path.join(home,'auth.json'),original)
  const document=exportCodexCpa(root,vm)
  assert.equal(document.type,'codex')
  assert.equal(document.account_id,'acct-99')
  assert.equal(document.expired,new Date(exp*1000).toISOString())
  assert.equal(document.last_refresh,'2026-11-07T00:00:00Z')
  const parsed=parseCodexCredentialInput(JSON.stringify(document))
  assert.equal(parsed.ok,true)
  assert.equal(parsed.account.expires_at,exp)
  assert.equal(parsed.account.last_refresh,document.last_refresh)
  assert.equal(parsed.account.refresh_token,'fake-rt')
  assert.equal(fs.readFileSync(path.join(home,'auth.json'),'utf8'),original)
})

test('CPA JSON timestamps are parsed without inventing new credential refreshes', () => {
  const result=parseCodexCredentialInput({type:'codex',access_token:'fake-at',refresh_token:'fake-rt',id_token:'fake-id',account_id:'acct',email:'fake@example.test',expired:'2030-03-17T17:46:40Z',last_refresh:'2026-11-07T00:00:00Z'})
  assert.equal(result.ok,true)
  assert.equal(result.account.expires_at,1900000000)
  assert.equal(result.account.last_refresh,'2026-11-07T00:00:00Z')
})

test('CPA credentials import preserves refresh metadata and never replaces a running client', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cpa-import-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const vm={id:'vm-99',status:'stopped'}
  const account={access_token:'fake-at',refresh_token:'fake-rt',id_token:'fake-id',chatgpt_account_id:'acct',last_refresh:'2026-11-07T00:00:00Z'}
  const home=importNativeCodexCredential(root,vm,account)
  const original=fs.readFileSync(path.join(home,'auth.json'),'utf8')
  assert.equal(JSON.parse(original).last_refresh,account.last_refresh)
  assert.throws(()=>importNativeCodexCredential(root,{...vm,status:'running'},{...account,access_token:'replacement'}),{code:'native_import_requires_stop'})
  assert.equal(fs.readFileSync(path.join(home,'auth.json'),'utf8'),original)
})
