import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

test('a CPA file imports into a stopped native account without starting its client for catalog sync', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cpa-import-route-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const dir=path.join(root,'vms/vm-01')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(root,'vms/vm-01.json'),JSON.stringify({id:'vm-01',platform:'openai',family:'codex',codex_backend:'official_native',status:'stopped'}))
  const document={type:'codex',access_token:'fake-at',refresh_token:'fake-rt',id_token:'fake-id',account_id:'fake-acct',last_refresh:'2026-11-07T00:00:00Z'}
  const response={}
  const handler=createPanelHandler({
    cfg:{paths:{project:root}},routingConfig:{},
    requireAuth(req){req.apiKeyKind='master';return true},
    readBody:async()=>({vm_id:'vm-01',type:'codex',mode:'json',auth_json:JSON.stringify(document)}),
    json(_res,status,body){Object.assign(response,{status,body});return true},
  })
  await handler({method:'POST'},{},new URL('http://localhost/api/panel/vms/import'))
  assert.equal(response.status,200,JSON.stringify(response.body))
  const vm=JSON.parse(fs.readFileSync(path.join(root,'vms/vm-01.json')))
  assert.equal(vm.status,'stopped')
  const auth=JSON.parse(fs.readFileSync(path.join(dir,'codex-native-home/auth.json')))
  assert.equal(auth.tokens.refresh_token,document.refresh_token)
  assert.equal(auth.last_refresh,document.last_refresh)
  assert.equal(fs.existsSync(path.join(dir,'run/codex-kernel.json')),false)
})

for (const [role,owner,status] of [['user','tenant-a',200],['user','tenant-b',404],['super','tenant-a',403]]) {
  test('CPA export enforces ownership and role: '+role+'/'+owner,async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'cpa-route-'))
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
    const home=path.join(root,'vms/vm-01/codex-native-home')
    fs.mkdirSync(home,{recursive:true})
    fs.writeFileSync(path.join(root,'vms/vm-01.json'),JSON.stringify({id:'vm-01',owner_user_id:owner,platform:'openai',family:'codex',codex_backend:'official_native',status:'running'}))
    fs.writeFileSync(path.join(home,'auth.json'),JSON.stringify({tokens:{access_token:'fake-at',refresh_token:'fake-rt',id_token:'fake-id',account_id:'fake-acct'}}))
    const response={headers:{},setHeader(k,v){this.headers[k]=v}}
    const handler=createPanelHandler({
      cfg:{paths:{project:root}},
      requireAuth(req){Object.assign(req,{apiKeyKind:'session',panelUser:'tenant-a',panelUserId:'tenant-a',panelRole:role});return true},
      json(_res,status,body){Object.assign(response,{status,body});return true},
    })
    await handler({method:'POST'},response,new URL('http://localhost/api/panel/vms/vm-01/export/cpa'))
    assert.equal(response.status,status)
    if (status===200) {assert.equal(response.body.type,'codex');assert.equal(response.body.access_token,'fake-at');assert.equal(response.headers['cache-control'],'no-store')}
    else assert.equal(response.body.access_token,undefined)
  })
}
