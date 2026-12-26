import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startGateway, api } from '../harness.mjs'

test('account settings persist, drive supplier batch tests, and reject invalid updates', async t => {
  const requests=[]
  const upstream=http.createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c)
    requests.push({path:req.url,body:JSON.parse(Buffer.concat(chunks).toString()),auth:req.headers.authorization})
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({status:'completed',output_text:'local-test-ok'}))
  })
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>upstream.close(resolve)))
  const gw=await startGateway();t.after(()=>gw.stop())
  const config={console:{account_refresh_seconds:12},providers:{request_timeout_seconds:60,test_timeout_seconds:10,test_max_output_tokens:256}}
  const saved=await api(gw,'PUT','/api/panel/routing',{body:config})
  assert.equal(saved.status,200,saved.text)
  const read=await api(gw,'GET','/api/panel/routing')
  assert.deepEqual(read.json.data.providers,config.providers)
  assert.deepEqual(read.json.data.console,config.console)
  const bad=await api(gw,'PUT','/api/panel/routing',{body:{providers:{test_timeout_seconds:0}}})
  assert.equal(bad.status,400,bad.text)
  assert.equal((await api(gw,'GET','/api/panel/vms')).json.data.refresh_interval_seconds,12)
  const create=await api(gw,'POST','/api/panel/api-endpoints',{body:{name:'Fixture',kind:'custom',wire_api:'responses',base_url:'http://127.0.0.1:'+upstream.address().port,models:[{name:'remote',alias:'coding'}],api_key_entries:[{api_key:'fixture-provider-key'}]}})
  assert.equal(create.status,201,create.text)
  const id=create.json.item.id
  const started=await api(gw,'POST','/api/panel/account-test-batch',{body:{vm_ids:[],providers:[{id}],model:'',prompt:'test',reasoning_effort:'high'}})
  assert.equal(started.status,200,started.text)
  let job
  for(let i=0;i<100;i++){
    job=(await api(gw,'GET','/api/panel/account-test-batch?results=1')).json.data.job
    if(job.status==='completed')break
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.equal(job.status,'completed')
  assert.equal(job.items.length,1)
  assert.equal(job.items[0].result.text,'local-test-ok')
  assert.equal(requests[0].body.model,'remote')
  assert.equal(requests[0].body.max_output_tokens,256)
  assert.equal(requests[0].auth,'Bearer fixture-provider-key')
  const listing=await api(gw,'GET','/api/panel/api-endpoints')
  assert.equal(listing.json.items[0].disabled,false)
  assert.equal(listing.json.items[0].api_key_entries[0].cooldown_until,null)
})
