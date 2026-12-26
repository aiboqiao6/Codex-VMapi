import assert from 'node:assert/strict'
import test from 'node:test'
import { accountCardTotp, parseMailbox, readAccountCardImport } from '../../src/lib/admin/account-card-format.mjs'

const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

test('import keeps three fields per account, ignoring blank lines and unrelated rows', () => {
  const sample = [
    '\uFEFF12月批次',
    '',
    '- Sample@example.test------some password!---' + seed.toLowerCase() + '----已验',
    '2. second@example.test-p&ss-' + seed.match(/.{4}/g).join(' '),
    '无关的文本',
    'broken@example.test--missing-seed--1234',
    'noPassword----    ---' + seed,
  ].join('\r\n')
  assert.deepEqual(readAccountCardImport(sample), {
    cards: [
      { account: 'Sample@example.test', password: 'some password!', seed },
      { account: 'second@example.test', password: 'p&ss', seed },
    ],
    ignored: 4,
  })
})

test('import preserves dashes inside emails and ignores everything after the key', () => {
  const fixtures = [
    ['cloud.pine_3r', 'sample!password'],
    ['64.west-field', 'fixture!pass#'],
    ['round.spruce', 'example@pass'],
    ['red-maple-2u', 'pass!example'],
    ['beacon.2', 'test!pass'],
    ['sunset.grove', 'test@example.test'],
    ['09.pine_valley', 'example#pass'],
    ['woodland-88.clearing', 'pass!fixture'],
    ['trail.cabin-65', 'sample@pass#'],
    ['valley42.hill', 'fixture#pass'],
  ]
  const cards = fixtures.map(([name, password]) => ({ account: name + '@example.test', password, seed }))
  const text = cards
    .map(({ account, password }) => `${account}----${password}----${seed}----free----任意备注\\`)
    .join('\n\\\n')
  assert.deepEqual(readAccountCardImport(text), { cards, ignored: 0 })
})

test('import accepts mixed separator lengths and keeps the selected first three fields', () => {
  const cards = [
    { account: 'test--a@example.test', password: 'password', seed },
    { account: 'sample@ops.team-east.example.test', password: 'hold!me', seed },
    { account: 'username', password: 'plain password', seed },
    { account: 'ordinary', password: 'mail@example.test', seed },
  ]
  const text = [
    `${cards[0].account}-${cards[0].password}---${seed}-${seed}`,
    `${cards[1].account} - ${cards[1].password} ------ ${seed}----not a plan`,
    `username----plain password-${seed}-other@example.test-password-${seed}`,
    `ordinary----mail@example.test----${seed}----free`,
    `bad-user@example.test----password----1234----${seed}`,
  ].join('\n')
  assert.deepEqual(readAccountCardImport(text), { cards, ignored: 1 })
})

test('TOTP matches the six-digit suffix of RFC 6238 SHA1 vectors across time steps', () => {
  assert.equal(accountCardTotp(seed, 59_000), '287082')
  assert.notEqual(accountCardTotp(seed, 60_000), '287082')
  assert.equal(accountCardTotp(seed, 1_111_111_109_000), '081804')
  assert.equal(accountCardTotp(seed, 1_111_111_111_000), '050471')
})

test('mailbox parsing preserves dashes and accepts only direct HTTP(S) links', () => {
  const url = 'https://mail-box.example.test/read-inbox?q=1--2#new'
  assert.deepEqual(parseMailbox(' team-a@in-box.example.test ------ ' + url + ' '), {
    email: 'team-a@in-box.example.test',
    url,
  })
  for (const text of [
    'test@example.test---javascript:alert(1)',
    'test@example.test---https://user:pw@example.test',
    'anything---https://mail.example.test',
    'test@example.test---https://mail.example.test\nextra',
  ])
    assert.throws(() => parseMailbox(text), { status: 400 })
})
