import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { accountCardTotp } from '../../src/lib/admin/account-card-format.mjs'
import { api, startGateway } from '../harness.mjs'

const endpoint = '/api/panel/account-cards'
const seed = 'JBSWY3DPEHPK3PXP'
const password = 'fixture card password'
const email = 'mail-box@example.test'
const mailboxUrl = 'https://in-box.example.test/read-mail?token=fictional'
const env = { KIN_BACKUP_DISABLED: '1' }

async function login(gw, username = 'admin', password = 'testpass') {
  const response = await api(gw, 'POST', '/api/panel/login', { body: { username, password } })
  assert.equal(response.status, 200, response.text)
  return response.headers.get('set-cookie').split(';')[0]
}

function panel(gw, cookie, method = 'GET', suffix = '', body) {
  return api(gw, method, endpoint + suffix, {
    headers: { authorization: '', cookie },
    body,
  })
}

test('admin cards have independent persistence, batch actions, live codes and mailbox links', {
  timeout: 25_000,
}, async (t) => {
  let gw = await startGateway({ env })
  const { project } = gw
  t.after(async () => {
    await gw.stop()
    fs.rmSync(project, { recursive: true, force: true })
  })
  let cookie = await login(gw)
  const me = await api(gw, 'GET', '/api/panel/me', { headers: { authorization: '', cookie } })
  assert.ok(me.json.data.views.includes('account-cards'))
  assert.equal((await api(gw, 'GET', endpoint)).status, 403)
  assert.equal((await api(gw, 'GET', endpoint, { headers: { authorization: '' } })).status, 401)
  await api(gw, 'POST', '/api/panel/users', { body: { username: 'reader', password: 'reader-pass', role: 'user' } })
  const tenant = await login(gw, 'reader', 'reader-pass')
  assert.equal((await panel(gw, tenant)).status, 403)

  const imported = await panel(gw, cookie, 'POST', '/import', {
    plan: 'Plus',
    text: [
      '已整理',
      '',
      'First@example.test----' + password + '--' + seed,
      'first@example.test-other password-' + seed,
      'second-with-dashes@example.test-' + password + '------' + seed + '-----free----任意备注',
      '不完整----输入',
    ].join('\n'),
  })
  assert.equal(imported.status, 200, imported.text)
  assert.deepEqual(imported.json.data, { imported: 2, duplicates: 1, ignored: 2 })
  const again = await panel(gw, cookie, 'POST', '/import', {
    plan: 'Pro',
    text: 'FIRST@example.test----do not overwrite----' + seed,
  })
  assert.deepEqual(again.json.data, { imported: 0, duplicates: 1, ignored: 0 })
  const result = await panel(gw, cookie)
  assert.equal(result.status, 200, result.text)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  const { items, server_time, totp_expires_at } = result.json.data
  assert.equal(result.json.data.total, 2)
  assert.equal(items.length, 2)
  assert.ok(items.some((item) => item.account === 'second-with-dashes@example.test'))
  assert.ok(totp_expires_at - server_time > 0 && totp_expires_at - server_time <= 30_000)
  assert.ok(items.every((item) => item.plan === 'Plus' && item.quality === 'unknown' && /^\d{6}$/.test(item.code)))
  assert.ok(!result.text.includes(seed) && !result.text.includes(password))
  const ids = items.map((item) => item.id)
  const first = items.find((item) => item.account === 'First@example.test').id
  assert.equal((await panel(gw, cookie, 'GET', '/' + first + '/password')).json.data.password, password)
  assert.equal((await panel(gw, cookie, 'PATCH', '', { plan: 'Pro', quality: 'degraded', ids })).json.data.updated, 2)
  assert.equal((await panel(gw, cookie, 'PATCH', '', { quality: 'normal', ids: [first] })).json.data.updated, 1)
  assert.equal((await panel(gw, cookie, 'PATCH', '', { quality: 'invalid', ids })).status, 400)
  assert.equal((await panel(gw, cookie, 'DELETE', '', { ids: [true] })).status, 400)
  assert.equal(
    (
      await panel(gw, cookie, 'POST', '/' + first + '/mailboxes', {
        text: email + '-----javascript:alert(1)',
      })
    ).status,
    400,
  )
  const mailbox = await panel(gw, cookie, 'POST', '/' + first + '/mailboxes', { text: email + '--' + mailboxUrl })
  assert.equal(mailbox.status, 200, mailbox.text)
  const mailboxPath = '/' + first + '/mailboxes/' + mailbox.json.data.id
  const redirect = await fetch(gw.baseUrl + endpoint + mailboxPath, { headers: { cookie }, redirect: 'manual' })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), mailboxUrl)
  assert.equal(redirect.headers.get('referrer-policy'), 'no-referrer')
  assert.equal((await panel(gw, tenant, 'GET', mailboxPath)).status, 403)
  const totpPath = '/' + first + '/totp'
  const replacement = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  assert.equal((await panel(gw, tenant, 'PUT', totpPath, { value: replacement })).status, 403)
  assert.equal(
    (await panel(gw, cookie, 'PUT', totpPath, { value: 'otpauth://hotp/Fake?secret=' + replacement })).status,
    400,
  )
  assert.equal(
    (
      await panel(gw, cookie, 'PUT', totpPath, {
        value: 'otpauth://totp/Fixture?secret=' + replacement,
      })
    ).status,
    200,
  )
  const old = gw
  await old.stop()
  gw = await startGateway({ env, project })
  cookie = await login(gw)
  const saved = await panel(gw, cookie)
  assert.equal(saved.json.data.total, 2)
  assert.equal(
    saved.json.data.items.find((item) => item.id === first).code,
    accountCardTotp(replacement, saved.json.data.server_time),
  )
  assert.equal(
    saved.json.data.items.find((item) => item.id !== first).code,
    accountCardTotp(seed, saved.json.data.server_time),
  )

  assert.equal(saved.json.data.items.find((item) => item.id === first).quality, 'normal')
  assert.equal(saved.json.data.items.find((item) => item.id === first).mailboxes[0].email, email)
  assert.ok(saved.json.data.items.every((item) => item.plan === 'Pro'))
  assert.ok(!saved.text.includes(mailboxUrl))
  const db = new DatabaseSync(path.join(project, 'data/account-cards/cards.sqlite'), { readOnly: true })
  try {
    const [stored] = db.prepare('SELECT password, seed FROM cards').all()
    assert.match(stored.password, /^enc:v1:/)
    assert.match(stored.seed, /^enc:v1:/)
    assert.match(db.prepare('SELECT url FROM mailboxes').get().url, /^enc:v1:/)
  } finally {
    db.close()
  }
  assert.equal((await panel(gw, cookie, 'GET', '/' + first + '/password')).json.data.password, password)
  assert.equal((await panel(gw, cookie, 'DELETE', '/degraded')).json.data.deleted, 1)
  assert.equal((await panel(gw, cookie)).json.data.items[0].id, first)
  assert.equal((await panel(gw, cookie, 'DELETE', '/degraded')).json.data.deleted, 0)
  assert.equal((await panel(gw, cookie, 'DELETE', '', { ids: [...ids, first] })).json.data.deleted, 1)
  assert.equal((await panel(gw, cookie)).json.data.total, 0)
  assert.equal((await panel(gw, cookie, 'GET', mailboxPath)).status, 404)
})
