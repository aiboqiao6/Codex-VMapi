import '../fixtures/kin-computer-test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

test('batch task routes are admin-only and GET is read-only',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'batch-routes-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 for(const role of ['user','super','admin']){
  let response
  const handler=createPanelHandler({cfg:{paths:{project:root}},routingConfig:{},requireAuth(req){req.panelRole=role;req.apiKeyKind=role==='admin'?'master':'user';return true},json(res,status,body){response={status,body};return true},readBody:async()=>({})})
  await handler({method:'GET'},{},new URL('http://localhost/api/panel/account-test-batch'))
  assert.equal(response.status,role==='admin'?200:403)
  if(role==='admin')assert.equal(response.body.data.job,null)
 }
})

test('an interrupted persisted batch releases completed reviews after controller restart',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'batch-review-routes-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 fs.mkdirSync(path.join(root,'vms'),{recursive:true})
 for(const id of ['vm-01','vm-02'])fs.writeFileSync(path.join(root,'vms',id+'.json'),JSON.stringify({id,name:id,codex_backend:'official_native',account_health:{status:'review_required',review_id:'review-'+id}}))
 // Create one long-lived manager via the public start route, using an invalid configuration
 // is deliberately avoided: a persisted interrupted task must release inbox entries.
 fs.mkdirSync(path.join(root,'.runtime'),{recursive:true})
 fs.writeFileSync(path.join(root,'.runtime/account-test-batch.json'),JSON.stringify({id:'old',status:'running',items:[{vm:{id:'vm-01'},state:'done',result:{ok:true,text:'saved'}}]}))
 let response
 const handler=createPanelHandler({cfg:{paths:{project:root}},routingConfig:{},requireAuth(req){req.panelRole='admin';req.apiKeyKind='master';return true},json(res,status,body){response={status,body};return true}})
 await handler({method:'GET'},{},new URL('http://localhost/api/panel/account-reviews'))
 assert.equal(response.status,200);assert.equal(response.body.data.items.length,2)
 const persisted=JSON.parse(fs.readFileSync(path.join(root,'.runtime/account-test-batch.json')))
 assert.equal(persisted.status,'interrupted')
})
