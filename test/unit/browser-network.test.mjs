import test from 'node:test'
import assert from 'node:assert/strict'
import { pinProxyEndpoint, firewallCommands } from '../../src/lib/browser/browser-network.mjs'
test('SOCKS destination DNS stays at proxy; only proxy endpoint is resolved on host', async () => {
  const seen = []
  const pinned = await pinProxyEndpoint('socks5://user:pass@proxy.example:1080', {
    lookup: async hostname => { seen.push(hostname); return { address: '192.0.2.20', family: 4 } },
  })
  assert.deepEqual(seen, ['proxy.example'])
  assert.equal(pinned.url, 'socks5h://user:pass@192.0.2.20:1080')
  assert.equal(pinned.port, 1080)
})
test('firewall restricts both families to loopback and exact numeric proxy TCP endpoint', () => {
  const commands = firewallCommands(1234, { address: '192.0.2.20', family: 4, port: 1080 })
  const v4 = commands.filter(c => c.includes('iptables'))
  const v6 = commands.filter(c => c.includes('ip6tables'))
  assert.ok(v4.some(c => c.includes('192.0.2.20') && c.includes('1080')))
  assert.ok(v4.some(c => c.includes('53') && c.includes('REJECT')))
  assert.ok(v6.some(c => c.includes('REJECT')))
  assert.ok(commands.every(c => c[0] === 'nsenter' && c.includes('1234')))
  assert.throws(() => firewallCommands(1, { address: '192.0.2.20', family: 4, port: 1080 }))
  assert.throws(() => firewallCommands(1234, { address: 'proxy.example', family: 4, port: 1080 }))
})

test('host network namespace is never a permitted firewall target', async () => {
  const { installBrowserNetworkFence } = await import('../../src/lib/browser/browser-network.mjs')
  let calls = 0
  await assert.rejects(installBrowserNetworkFence('/unused', {
    id: 'vm-test', browser_environment: { network_policy: 2, container_id: 'owned' },
  }, { Id: 'owned', State: { Running: true, Pid: process.pid }, Config: { Labels: {
    'vm2api.browser': '1', 'vm2api.account': 'vm-test',
  } } }, { address: '192.0.2.20', family: 4, port: 1080 }, {
    challenge: 'a'.repeat(64), readlink: () => 'net:[host]', run: async () => { calls++ },
  }), /网络隔离/)
  assert.equal(calls, 0)
})
test('Docker embedded DNS is rejected before loopback even after its destination port is translated', () => {
  const commands = firewallCommands(1234, { address: '192.0.2.20', family: 4, port: 1080 })
  const rules = commands.filter(c => c.includes('iptables'))
  const embedded = rules.findIndex(c => c.includes('127.0.0.11/32') && c.includes('REJECT'))
  const loopback = rules.findIndex(c => c.includes('lo') && c.includes('ACCEPT'))
  assert.ok(embedded >= 0 && embedded < loopback)
  assert.ok(!rules[embedded].includes('--dport'))
})
test('loopback upstream is mapped to the Docker host gateway, not the container itself', async () => {
  const pinned = await pinProxyEndpoint('socks5://127.0.0.1:1080', { hostGateway: '172.17.0.1' })
  assert.equal(pinned.url, 'socks5h://172.17.0.1:1080')
  await assert.rejects(pinProxyEndpoint('socks5://127.0.0.1:53'))
  await assert.rejects(pinProxyEndpoint('file:///etc/passwd'))
})
test('local proxy aliases select IPv4 without a host DNS dependency before gateway mapping', async () => {
  for (const host of ['localhost','host.docker.internal']) {
    const selected = await pinProxyEndpoint('socks5://' + host + ':1080', {lookup:async()=>{throw new Error('must not query DNS')}})
    assert.equal(selected.family,4)
    assert.equal(selected.address,'127.0.0.1')
  }
})

