import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureBrowserNetwork, browserNetworkName, firewallCommands } from '../../src/lib/browser/browser-network.mjs'

const namespace='isolated-test'
function info(family=6) {return {Name:browserNetworkName(namespace,family),EnableIPv6:family===6,EnableIPv4:family===4,Driver:'bridge',Labels:{'vm2api.deployment':namespace,'vm2api.browser-network':'1'},IPAM:{Config:[{Gateway:family===6?'fd00:1234::1':'172.30.0.1'}]}}}

test('a new browser gets an owned dual-stack network without modifying the default bridge',async()=>{
  const calls=[]
  const result=await ensureBrowserNetwork(namespace,{run:async(command,args)=>{
    calls.push([command,...args])
    if(args[1]==='inspect' && calls.length===1)throw Object.assign(new Error('missing'),{stderr:'Error response from daemon: network '+browserNetworkName(namespace)+' not found'})
    return {stdout:args[1]==='inspect'?JSON.stringify([info()]):'created'}
  }})
  assert.equal(result.Name,browserNetworkName(namespace))
  const create=calls.find(c=>c.includes('create'))
  assert.ok(create.includes('--ipv6'))
  assert.ok(create.includes('--ipv4=false'))
  assert.ok(create.includes('vm2api.deployment='+namespace))
  assert.ok(calls.every(c=>!c.includes('bridge')&&!c.includes('connect')&&!c.includes('disconnect')&&!c.includes('restart')))
})

test('IPv4-only proxy networks do not require IPv6 support or allocate IPv6',async()=>{
  const calls=[]
  const result=await ensureBrowserNetwork(namespace,{family:4,run:async(command,args)=>{
    calls.push([command,...args])
    if(args[1]==='inspect'&&calls.length===1)throw Object.assign(new Error('missing'),{stderr:'No such network'})
    return {stdout:args[1]==='inspect'?JSON.stringify([info(4)]):'created'}
  }})
  assert.equal(result.EnableIPv6,false)
  const create=calls.find(c=>c.includes('create'))
  assert.ok(create.includes('--ipv6=false'))
  assert.ok(!create.includes('--ipv6'))
  assert.notEqual(browserNetworkName(namespace,4),browserNetworkName(namespace,6))
})

test('foreign or non-IPv6 networks are rejected without any mutation',async()=>{
  for(const value of [{...info(),Labels:{}},{...info(),EnableIPv6:false}]) {
    let calls=0
    await assert.rejects(ensureBrowserNetwork(namespace,{run:async()=>{calls++;return {stdout:JSON.stringify([value])}}}),/网络/)
    assert.equal(calls,1)
  }
})

test('network creation errors do not downgrade to IPv4 or edit daemon settings',async()=>{
  const calls=[]
  await assert.rejects(ensureBrowserNetwork(namespace,{run:async(command,args)=>{
    calls.push([command,...args])
    if(args[1]==='inspect')throw Object.assign(new Error('missing'),{stderr:'No such network'})
    throw Object.assign(new Error('IPv6 unavailable'),{stderr:'ip6tables unavailable'})
  }}))
  assert.equal(calls.length,2)
})

test('IPv6 proxy fences permit only hop-limited neighbor discovery in addition to proxy TCP',()=>{
  const rules=firewallCommands(4321,{address:'fd00:1234::1',family:6,port:1080})
  for(const type of ['135','136']) {
    assert.ok(rules.some(c=>c.includes('ip6tables')&&c.includes(type)&&c.includes('--hl-eq')&&c.includes('255')&&c.includes('ACCEPT')))
  }
  assert.ok(rules.some(c=>c.includes('ip6tables')&&c.includes('fd00:1234::1')&&c.includes('1080')&&c.includes('ACCEPT')))
  assert.ok(rules.some(c=>c.includes('ip6tables')&&c.includes('53')&&c.includes('REJECT')))
})
