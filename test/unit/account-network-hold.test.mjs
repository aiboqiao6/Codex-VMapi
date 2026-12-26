import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { accountNetworkAllowed, assertAccountNetworkAllowed } from '../../src/lib/transport/account-network-hold.mjs'

test('maintenance hold blocks every account and permits only explicitly named test accounts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'network-hold-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.runtime'))
  assert.equal(accountNetworkAllowed(root, 'vm-01'), true)
  const file = path.join(root, '.runtime/account-network-hold.json')
  fs.writeFileSync(file, JSON.stringify({ active: true }))
  assert.equal(accountNetworkAllowed(root, 'vm-01'), false)
  assert.throws(() => assertAccountNetworkAllowed(root, 'vm-05'), { code: 'account_network_hold' })
  fs.writeFileSync(file, JSON.stringify({ active: true, test_accounts: ['vm-05'] }))
  assert.equal(accountNetworkAllowed(root, 'vm-05'), true)
  assert.equal(accountNetworkAllowed(root, 'vm-04'), false)
  fs.writeFileSync(file, '{broken')
  assert.equal(accountNetworkAllowed(root, 'vm-05'), false)
})
