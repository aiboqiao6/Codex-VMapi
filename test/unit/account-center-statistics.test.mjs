import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { closeDatabase, createDatabase, openDatabase } from '../../src/lib/db/database.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { UsageLogsView as UsageLogsViewRepo } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { StatisticsRepo } from '../../src/lib/db/repos/statistics-repo.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

test('source statistics groups supplier keys by endpoint alongside OAuth containers and resolves safe names', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'source-stats-'))
  const db=createDatabase({dbPath:path.join(dir,'test.db')})
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true})})
  db.exec("INSERT INTO vms(id,name,vm_json) VALUES('vm-a','OAuth A','{}'); INSERT INTO api_endpoints(id,name,base_url) VALUES('ep_a','Supplier A','https://example.invalid'); INSERT INTO api_endpoint_keys(id,endpoint_id,api_key) VALUES('ek_a','ep_a','SECRET-one'),('ek_b','ep_a','SECRET-two');")
  const logs=new UsageLogsRepo(db)
  for(const [id,vm,account] of [['l1','vm-a','vm-a'],['l2',null,'ek_a'],['l3',null,'ek_b']])
    logs.insertSummary({id,request_id:id,created_at:'2026-11-08T01:00:00.000Z',method:'POST',path:'/v1/responses',status:200,vm_id:vm,account_id:account,model:'m',input_tokens:10,output_tokens:5})
  const stats=new StatisticsRepo(db)
  const options={range:'today',tz:'UTC',now:Date.parse('2026-11-08T02:00:00Z')}
  const board=stats.leaderboard({...options,scope:'source'})
  assert.equal(board.entries[0].id,'ep_a')
  assert.equal(board.entries[0].name,'Supplier A')
  assert.equal(board.entries[0].totalRequests,2)
  assert.equal(board.entries[1].name,'OAuth A')
  assert.equal(stats.statistics({...options,dimension:'source'}).totals.requests,3)
  const view=new UsageLogsViewRepo(db)
  const filters=view.filterOptions()
  assert.ok(filters.accounts.some(row=>row.id==='ek_a' && row.name.includes('Supplier A')))
  assert.ok(!JSON.stringify(filters).includes('SECRET-one'))
})

test('the panel can respond while daily statistics are being read', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'concurrent-stats-'))
  const db = openDatabase({ dbPath: path.join(dir, 'test.db') })
  t.after(() => {
    closeDatabase()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const now = new Date(Date.now() - 3000).toISOString()
  new UsageLogsRepo(db).insertSummary({
    id: 'row', request_id: 'request', created_at: now, method: 'POST',
    path: '/v1/responses', status: 200, model: 'test-model', input_tokens: 17,
    outbound_session_id: 'test-session', user_id: 'tenant-a',
  })
  const handle = createPanelHandler({
    cfg: { paths: { project: dir } },
    requireAuth(req) {
      req.panelUser = 'admin'
      req.panelRole = req.fixtureOwner ? 'user' : 'admin'
      req.panelUserId = req.fixtureOwner
      return true
    },
    json(res, status, body) {
      res.status = status
      res.body = body
      return true
    },
  })
  const request = (pathname, fixtureOwner) => {
    const res = {}
    const done = handle({ method: 'GET', url: pathname, headers: {}, fixtureOwner }, res, new URL('http://localhost' + pathname))
    return { done, res }
  }
  const reports = [
    request('/api/panel/statistics?range=7days'),
    request('/api/panel/statistics/leaderboard?range=7days'),
    request('/api/panel/usage-logs/overview'),
    request('/api/panel/usage-logs/active-sessions'),
  ]
  const me = request('/api/panel/me')
  assert.equal(me.res.status, 200)
  assert.ok(reports.every(({ res }) => res.status === undefined))
  await Promise.all(reports.map(({ done }) => done))
  assert.deepEqual(reports.map(({ res }) => res.status), [200, 200, 200, 200])
  assert.equal(reports[0].res.body.data.totals.tokens, 17)
  assert.equal(reports[1].res.body.data.entries[0].id, 'test-model')
  assert.equal(reports[2].res.body.data.rpm, 1)
  assert.equal(reports[3].res.body.data.sessions[0].sessionId, 'test-session')

  const sameReport = '/api/panel/statistics?range=7days'
  const mine = request(sameReport, 'tenant-a')
  const other = request(sameReport, 'tenant-b')
  await Promise.all([mine.done, other.done])
  assert.equal(mine.res.body.data.totals.tokens, 17)
  assert.equal(other.res.body.data.totals.tokens, 0)
})
