import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateDockerHardware, applyDockerHardware, readDockerHardware, HARDWARE_FIELDS } from '../../src/lib/vm/docker-hardware.mjs'
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'docker-hardware-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const base=path.join(root,'vms/vm-01/kvm/fingerprint');for(const [rel] of Object.values(HARDWARE_FIELDS)){const f=path.join(base,rel);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,'original\n')}return {root,base,vm:{id:'vm-01',status:'stopped',codex_backend:'official_native',machine:{memory:'512m'}}}}
test('validates resource limits and all identity input before writes',()=>{assert.deepEqual(validateDockerHardware({resources:{memory:'3g',docker_cpus:1.5}}).resources,{memory:'3g',docker_cpus:1.5});for(const body of [{resources:{memory:'1g;rm'}},{resources:{docker_cpus:NaN}},{identity:{machine_id:'bad'}},{identity:{mac:'ff:00:00:00:00:01'}},{identity:{'../escape':'x'}},{resources:{disk_gb:10}}])assert.throws(()=>validateDockerHardware(body),{status:400})})
test('updates identity files in place and flags Docker hostname/MAC recreation',async t=>{const f=fixture(t);const file=path.join(f.base,'system/etc/hostname'),inode=fs.statSync(file).ino;let saved;const result=await applyDockerHardware(f.root,f.vm,{resources:{memory:'2g',docker_cpus:2},identity:{hostname:'workstation-a',sys_vendor:'Custom vendor'}},{persist:(root,id,patch)=>saved={...f.vm,...patch(f.vm)}});assert.equal(fs.statSync(file).ino,inode);assert.equal(result.identity.hostname,'workstation-a');assert.equal(saved.machine.docker_cpus,2);assert.equal(result.restart_required,true)})
test('persistence failure rolls back original mounted files',async t=>{const f=fixture(t);await assert.rejects(()=>applyDockerHardware(f.root,f.vm,{identity:{sys_vendor:'new'}},{persist:()=>{throw Error('disk failed')}}),/disk failed/);assert.equal(readDockerHardware(f.root,f.vm).identity.sys_vendor,'original')})
test('rejects symlink device files',async t=>{const f=fixture(t);const p=path.join(f.base,'system/etc/hostname');fs.unlinkSync(p);fs.symlinkSync('/etc/hostname',p);await assert.rejects(()=>applyDockerHardware(f.root,f.vm,{identity:{hostname:'new'}},{persist:()=>assert.fail('symlink was accepted')}),{status:409})})

test('saving hardware for an uncapped deployment cannot reapply a container memory limit', async (t) => {
  const f = fixture(t)
  f.vm.status = 'running'
  fs.mkdirSync(path.join(f.root, '.runtime'))
  fs.writeFileSync(path.join(f.root, '.runtime/host-deployment.json'), JSON.stringify({
    schema: 1, controller: 'host', account_runtime: 'docker', mode: 'active',
    namespace: 'test-hardware', account_image: 'test:image', account_memory_unlimited: true,
  }))
  const result = await applyDockerHardware(f.root, f.vm, { resources: { memory: '2g' }, identity: { sys_vendor: 'New vendor' } }, {
    run: () => assert.fail('saving memory cannot call Docker in an uncapped deployment'),
    persist: (_root, _id, patch) => {
      const saved = { ...f.vm, ...patch(f.vm) }
      assert.equal(saved.machine.memory, '512m')
      return saved
    },
  })
  assert.equal(result.memory_unlimited, true)
  assert.equal(result.resources.memory, undefined)
  assert.equal(result.identity.sys_vendor, 'New vendor')
})

test('editing CPU avoids Docker reapplying its saved memory limits on an old container', async (t) => {
  const f = fixture(t)
  f.vm.status = 'running'
  fs.mkdirSync(path.join(f.root, '.runtime'))
  fs.writeFileSync(path.join(f.root, '.runtime/host-deployment.json'), JSON.stringify({
    schema: 1, controller: 'host', account_runtime: 'docker', mode: 'active',
    namespace: 'test-hardware', account_image: 'test:image', account_memory_unlimited: true,
  }))
  const id = 'c'.repeat(64)
  const quotas = []
  await applyDockerHardware(f.root, f.vm, { resources: { docker_cpus: 2 } }, {
    run: async (args) => {
      assert.equal(args[0], 'inspect')
      return JSON.stringify([{
        Id: id, State: { Running: true, Pid: 321 }, HostConfig: { Memory: 536870912, NanoCpus: 0 },
        Config: { Labels: {
          'vm2api.account': 'vm-01', 'vm2api.deployment': 'test-hardware', 'vm2api.native.role': 'codex-account-v1',
        } },
      }])
    },
    persist: (_root, _id, patch) => ({ ...f.vm, ...patch(f.vm) }),
    updateCpuQuota: async (pid, containerId, cpus) => {
      quotas.push([pid, containerId, cpus])
      return async () => {}
    },
  })
  assert.deepEqual(quotas, [[321, id, 2]])
})

test('live CPU/memory update verifies ownership and rolls Docker limits back on persistence failure',async t=>{
 const f=fixture(t);f.vm.status='running';fs.mkdirSync(path.join(f.root,'.runtime'));fs.writeFileSync(path.join(f.root,'.runtime/host-deployment.json'),JSON.stringify({schema:1,controller:'host',account_runtime:'docker',mode:'active',namespace:'test-hardware',account_image:'test:image'}))
 const id = 'a'.repeat(64)
 const commands=[];const run=async args=>{commands.push(args);if(args[0]==='inspect')return JSON.stringify([{Id:id,State:{Running:true},Config:{Labels:{'vm2api.account':'vm-01','vm2api.deployment':'test-hardware','vm2api.native.role':'codex-account-v1'}},HostConfig:{Memory:536870912,NanoCpus:500000000}}]);return ''}
 await assert.rejects(()=>applyDockerHardware(f.root,f.vm,{resources:{memory:'768m',docker_cpus:1.5}},{run,persist:()=>{throw Error('save failed')}}),/save failed/)
 assert.deepEqual(commands[1],['update','--memory','768m','--memory-swap','768m','--cpus','1.5',id])
 assert.deepEqual(commands[2],['update','--memory','512m','--memory-swap','512m','--cpus','0.5',id])
})
