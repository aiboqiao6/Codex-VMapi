import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startGateway, api } from '../harness.mjs'

test('supplier creation, model discovery, API-category routing, errors without cooldown, and disable work end to end',async t=>{
  let overload=false
  const received=[]
  const upstream=http.createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c)
    received.push({path:req.url,auth:req.headers.authorization,body:chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null})
    res.setHeader('content-type','application/json')
    if(req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:'my-model'}]}))
    if(overload) {res.statusCode=429;return res.end(JSON.stringify({error:{code:'rate_limit_exceeded',message:'fake rate limit'}}))}
    res.end(JSON.stringify({id:'resp-local',status:'completed',output_text:'local-provider-ok',usage:{input_tokens:2,output_tokens:3,total_tokens:5}}))
  })
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>upstream.close(resolve)))
  const gateway=await startGateway()
  t.after(()=>gateway.stop())
  const created=await api(gateway,'POST','/api/panel/api-endpoints',{body:{name:'Fixture provider',kind:'custom',base_url:'http://127.0.0.1:'+upstream.address().port,wire_api:'auto',api_key_entries:[{api_key:'fake-upstream-key'}],models:[{name:'my-model',alias:'alias-model'}]}})
  assert.equal(created.status,201,created.text)
  const id=created.json.item.id
  const discovery=await api(gateway,'POST','/api/panel/api-endpoints/'+id+'/fetch-models',{body:{apply:false}})
  assert.equal(discovery.status,200,discovery.text)
  assert.equal(discovery.json.models[0].name,'my-model')
  const key=await api(gateway,'POST','/api/panel/api-keys',{body:{name:'supplier-test',category:'api'}})
  assert.equal(key.status,201,key.text)
  const headers={authorization:'Bearer '+key.json.item.key}
  const body={model:'alias-model',input:'hello',stream:false}
  const first=await api(gateway,'POST','/v1/responses',{headers,body})
  assert.equal(first.status,200,first.text)
  assert.equal(first.json.output_text,'local-provider-ok')
  assert.equal(received.at(-1).auth,'Bearer fake-upstream-key')
  assert.equal(received.at(-1).body.model,'my-model')
  overload=true
  assert.equal((await api(gateway,'POST','/v1/responses',{headers,body})).status,429)
  overload=false
  assert.equal((await api(gateway,'POST','/v1/responses',{headers,body})).status,200,'supplier key must not cool down')
  const listing=await api(gateway,'GET','/api/panel/api-endpoints')
  assert.equal(listing.json.items[0].api_key_entries[0].api_key.includes('fake-upstream-key'),false)
  await api(gateway,'PATCH','/api/panel/api-endpoints/'+id,{body:{disabled:true}})
  assert.equal((await api(gateway,'POST','/v1/responses',{headers,body})).status,404)
})
