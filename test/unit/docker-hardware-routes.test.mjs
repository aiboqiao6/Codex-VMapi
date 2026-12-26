import '../fixtures/kin-computer-test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { HARDWARE_FIELDS } from '../../src/lib/vm/docker-hardware.mjs'

test('hardware endpoint is admin-only and writes stopped account resource/device configuration',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hardware-route-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 for(const [relative]of Object.values(HARDWARE_FIELDS)){const file=path.join(root,'vms/vm-01/kvm/fingerprint',relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'original\n')}
 fs.writeFileSync(path.join(root,'vms/vm-01.json'),JSON.stringify({id:'vm-01',status:'stopped',codex_backend:'official_native',machine:{memory:'512m'},owner_user_id:'u-1'}))
 for(const role of ['user','super','admin']){
  let response
  const handler=createPanelHandler({cfg:{paths:{project:root}},routingConfig:{},requireAuth(req){req.panelRole=role;req.apiKeyKind=role==='admin'?'master':'user';req.panelUserId='u-1';return true},readBody:async()=>({resources:{memory:'3g',docker_cpus:2},identity:{sys_vendor:'Custom'}}),json(res,status,body){response={status,body};return true}})
  await handler({method:'POST'},{},new URL('http://localhost/api/panel/vms/vm-01/hardware'))
  assert.equal(response.status,role==='admin'?200:403,JSON.stringify(response))
  if(role==='admin'){assert.equal(response.body.data.resources.memory,'3g');assert.equal(response.body.data.identity.sys_vendor,'Custom')}
 }
})

test('a delayed Docker update keeps other panel requests responsive and serializes writes to its account', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-hardware-route-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.mkdirSync(path.join(root, 'vms'))
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), JSON.stringify({
    schema: 1, controller: 'host', mode: 'active', account_runtime: 'docker',
    namespace: 'test-hardware', account_image: 'test:image',
  }))
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify({
    id: 'vm-01', status: 'running', codex_backend: 'official_native', machine: { memory: '512m' },
  }))

  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const docker = path.join(bin, 'docker')
  const calls = path.join(root, 'calls')
  const release = path.join(root, 'release')
  fs.writeFileSync(docker, `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_HARDWARE_TEST_CALLS"
case "$1" in
  inspect) printf '%s\\n' '[{"Id":"${'a'.repeat(64)}","State":{"Running":true},"Config":{"Labels":{"vm2api.account":"vm-01","vm2api.deployment":"test-hardware","vm2api.native.role":"codex-account-v1"}},"HostConfig":{"Memory":536870912,"NanoCpus":0}}]' ;;
  update)
    for i in 1 2 3 4 5 6 7 8 9 10; do
      if test -e "$DOCKER_HARDWARE_TEST_RELEASE"; then exit 0; fi
      sleep 0.1
    done ;;
esac
`, { mode: 0o700 })
  const environment = { PATH: bin + path.delimiter + process.env.PATH, DOCKER_HARDWARE_TEST_CALLS: calls, DOCKER_HARDWARE_TEST_RELEASE: release }
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  const handler = createPanelHandler({
    cfg: { paths: { project: root } }, routingConfig: {},
    requireAuth(req) { req.panelRole = 'admin'; req.apiKeyKind = 'master'; return true },
    readBody: async (req) => ({ resources: { memory: req.memory } }),
    json: (res, status, body) => Object.assign(res, { status, body }),
  })
  const url = new URL('http://localhost/api/panel/vms/vm-01/hardware')
  const first = {}, second = {}, read = {}
  const firstUpdate = handler({ method: 'POST', memory: '768m' }, first, url)
  const secondUpdate = handler({ method: 'POST', memory: '1g' }, second, url)
  try {
    await nextTurn()
    await handler({ method: 'GET' }, read, url)
    assert.equal(read.body.data.resources.memory, '512m')
    assert.equal(first.status, undefined)
    assert.equal(second.status, undefined)
  } finally {
    fs.writeFileSync(release, '')
    await Promise.all([firstUpdate, secondUpdate])
  }
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(second.body.data.resources.memory, '1g')
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => line.split(' ')[0]),
    ['inspect', 'update', 'inspect', 'update'])
})
