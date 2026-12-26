/** Disposable Linux lab only: no real accounts or public targets. */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import dgram from 'node:dgram'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { prepareBrowserEnvironment, browserControl } from '../../src/lib/browser/docker-browser.mjs'
import { syncBrowserEnvironment } from '../../src/lib/browser/proxy-environment.mjs'
import { createCodexLoginRuntime } from '../../src/lib/transport/codex-login-runtime.mjs'
import { createBrowserDisplay, mintDisplayTicket } from '../../src/lib/browser/browser-display.mjs'
import { ensureBrowserNetwork } from '../../src/lib/browser/browser-network.mjs'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { registerStartupProxyPool } from '../../src/lib/vm/startup-proxy-probe.mjs'
import { probeProxyTransport } from '../../src/lib/vm/proxy-geo.mjs'
import crypto from 'node:crypto'
import WebSocket from 'ws'
import { probeRfbClipboard } from './rfb-clipboard-probe.mjs'
if (process.platform !== 'linux' || process.env.VM2API_BROWSER_LAB !== '1')
  throw new Error('Run only on the isolated browser lab with VM2API_BROWSER_LAB=1')
const run = promisify(execFile), root = fs.mkdtempSync('/tmp/vm2api-privacy-')
const namespace = 'browser-privacy-' + crypto.randomBytes(4).toString('hex')
fs.mkdirSync(root + '/deploy')
fs.copyFileSync(new URL('../../deploy/browser-seccomp.json', import.meta.url), root + '/deploy/browser-seccomp.json')
const inspect = async id => JSON.parse((await run('docker', ['inspect', id])).stdout)[0]
const image = (await inspect(process.env.VM2API_BROWSER_LAB_IMAGE || 'vm2api-codex-browser:20261106-protected')).Id
fs.mkdirSync(root + '/.runtime', { recursive: true })
fs.mkdirSync(root + '/vms', { recursive: true })
fs.writeFileSync(root + '/.runtime/host-deployment.json', JSON.stringify({ schema: 1, controller: 'host', account_runtime: 'docker', mode: 'active', namespace, account_image: image }))
process.env.KIN_PROXY_PROBE_URL = 'http://proxy-probe.invalid/check'
const family = process.env.VM2API_BROWSER_LAB_FAMILY === '6' ? 6 : 4
new SettingsRepo(openDatabase({dbPath:':memory:'})).set('proxy_pool_config', {ipv6_enabled:family === 6})
const network = await ensureBrowserNetwork(namespace, {family})
const gateway = network.IPAM.Config.find(v => v.Gateway)?.Gateway
const proxyUrl='socks5://' + (family===6?'['+gateway+']':gateway) + ':18889'
const unregister=registerStartupProxyPool(root,{
  getProxyByIdWithAuth:()=>({url:proxyUrl}),
  detectGeo:()=>assert.fail('prepared browser startup must use its bound metadata'),
  probeById:async id=>{assert.equal(id,'test-proxy');return {ok:true,probe:await probeProxyTransport(proxyUrl)}},
})
assert.equal(net.isIP(gateway), family)
assert.equal(network.EnableIPv6, family === 6)
assert.equal(network.IPAM.Config.filter(v => v.Gateway).length, 1)
const destinations = [], sockets = new Set()
const proxy = net.createServer(socket => {
  sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {})
  let phase = 0, buffer = Buffer.alloc(0)
  socket.on('data', data => {
    buffer = Buffer.concat([buffer, data])
    if (phase === 0 && buffer.length >= 3) {
      const size = 2 + buffer[1]; if (buffer.length < size) return
      buffer = buffer.subarray(size); socket.write(Buffer.from([5, 0])); phase = 1
    }
    if (phase === 1 && buffer.length >= 5) {
      const type = buffer[3], size = type === 3 ? 7 + buffer[4] : type === 1 ? 10 : 22
      if (buffer.length < size) return
      destinations.push({ type, name: type === 3 ? buffer.subarray(5, 5 + buffer[4]).toString() : 'numeric' })
      buffer = buffer.subarray(size); socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); phase = 2
    }
    if (phase === 2 && buffer.includes(Buffer.from('\r\n\r\n'))) {
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 5\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\nready'); phase = 3
    }
  })
})
await new Promise(resolve => proxy.listen(18889, gateway, resolve))
let directTcp = 0, stunUdp = 0, dnsUdp = 0
const sink = net.createServer(socket => { directTcp++; socket.destroy() })
await new Promise(resolve => sink.listen(19304, gateway, resolve))
const stun = dgram.createSocket('udp' + family), dnsSink = dgram.createSocket('udp' + family)
stun.on('message', () => stunUdp++); dnsSink.on('message', () => dnsUdp++)
await new Promise(resolve => stun.bind(19302, gateway, resolve))
await new Promise(resolve => dnsSink.bind(53, gateway, resolve))
const display = createBrowserDisplay({ root }), web = http.createServer()
web.on('upgrade', (req, socket, head) => display.handleUpgrade(req, socket, head))
await new Promise(resolve => web.listen(18890, '127.0.0.1', resolve))
const report = []
const nodeIn = async (id, code) => JSON.parse((await run('docker', ['exec', '-e', 'PRIVACY_GATEWAY=' + gateway, id, 'node', '-e', code], { timeout: 15000 })).stdout)
try {
  for (const [number, kernel] of [[996, 'standard'], [997, 'fingerprint']]) {
    let vm = { id: 'vm-' + number, name: String(number), family: 'codex', platform: 'openai', status: 'stopped',
      kernel: 'ubuntu-24.04', codex_backend: 'official_native', native_handoff_required: false, fingerprint: {},
      proxy: { id: 'test-proxy', url: 'socks5://' + (family === 6 ? '[' + gateway + ']' : gateway) + ':18889' }, machine: { memory: '2g', docker_cpus: 1 },
      runtime: { type: 'docker' }, browser_environment: { schema: 1, network_policy: 2, kernel, image, binary: '/opt/browser/' + kernel + '/chrome', state: 'pending' } }
    const record = root + '/vms/' + vm.id + '.json'
    fs.writeFileSync(record, JSON.stringify(vm))
    assert.equal((await syncBrowserEnvironment(root, { getProxyByIdWithAuth: () => ({ geo: { country_code: 'JP', region: 'Tokyo', timezone: 'Asia/Tokyo' } }) }, vm.id, { detect: false })).ok, true)
    vm = JSON.parse(fs.readFileSync(record))
    assert.equal((await prepareBrowserEnvironment(root, vm)).ready, true)
    vm = JSON.parse(fs.readFileSync(record)); const id = vm.browser_environment.container_id
    const container = await inspect(id)
    assert.equal(container.HostConfig.NetworkMode, network.Name)
    const addresses = Object.values(container.NetworkSettings.Networks)[0]
    assert.equal(Boolean(addresses.IPAddress), family === 4)
    assert.equal(Boolean(addresses.GlobalIPv6Address), family === 6)
    assert.equal((await browserControl(root, vm, 'open')).browser_open, true)
    const login = await createCodexLoginRuntime({ root, vm, id: crypto.randomUUID() })
    await login.rpc.start()
    const grant = mintDisplayTicket(root, vm, 'master')
    const rfb = await new Promise((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:18890/api/panel/vms/' + vm.id + '/browser/display?ticket=' + grant.ticket, { origin: 'http://127.0.0.1:18890' })
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('RFB timeout')) }, 10000)
      ws.once('message', data => { clearTimeout(timer); resolve(data.toString().trim()); ws.close() }); ws.once('error', reject)
    })
    assert.match(rfb, /^RFB /)
    // Wait for the previous one-use display session to close before minting another.
    await new Promise(resolve => setTimeout(resolve,300))
    const clipGrant=mintDisplayTicket(root,vm,'master')
    const clipboard=await probeRfbClipboard('ws://127.0.0.1:18890/api/panel/vms/'+vm.id+'/browser/display?ticket='+clipGrant.ticket,id)
    const launchArgs = await nodeIn(id, (function () {
      const f = require('fs')
      for (const p of f.readdirSync('/proc')) {
        if (!/^[0-9]+$/.test(p)) continue
        try {
          const a = f.readFileSync('/proc/' + p + '/cmdline', 'utf8').split(String.fromCharCode(0)).filter(Boolean)
          if (a.includes('--proxy-server=http://127.0.0.1:18991') && !a.some(x => x.startsWith('--type='))) { console.log(JSON.stringify(a)); break }
        } catch {}
      }
    }).toString().replace(/^function \(\)/, '(function ()') + ')()')
    assert.ok(launchArgs.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'))
    assert.ok(launchArgs.includes('--disable-extensions'))
    assert.ok(!launchArgs.some(arg => arg.startsWith('--load-extension=')))
    fs.writeFileSync(root + '/vms/' + vm.id + '/run/privacy-browser-args.json', JSON.stringify(launchArgs), { mode: 0o644 })
    fs.copyFileSync(new URL('./browser-cdp-privacy-probe.mjs', import.meta.url), root + '/vms/' + vm.id + '/run/privacy-probe.mjs')
    await browserControl(root, vm, 'close')
    assert.equal(login.rpc.dead, false)
    const cdp = JSON.parse((await run('docker', ['exec', id, 'node', '/run/kin/privacy-probe.mjs', gateway], { timeout: 55000 })).stdout)
    assert.equal(cdp.env.timezone, 'Asia/Tokyo')
    assert.equal(cdp.env.language, 'en-US')
    assert.deepEqual(cdp.candidates, [])
    const directCode = async function () {
      const n = require('net'), h = require('http'), d = require('dgram'), dns = require('dns').promises, gateway = process.env.PRIVACY_GATEWAY
      const tcp = await new Promise(r => { const s = n.connect(19304, gateway); s.on('connect', () => { s.destroy(); r('connected') }); s.on('error', e => r(e.code)); s.setTimeout(1500, () => { s.destroy(); r('timeout') }) })
      const ipv6 = await new Promise(r => { const s = n.connect(443, '2001:db8::1'); s.on('connect', () => { s.destroy(); r('connected') }); s.on('error', e => r(e.code)); s.setTimeout(1500, () => { s.destroy(); r('timeout') }) })
      const s = d.createSocket(gateway.includes(':') ? 'udp6' : 'udp4'); s.on('error', () => {}); s.send(Buffer.from('dns-test'), 53, gateway); s.send(Buffer.from('stun-test'), 19302, gateway)
      const lookup = await dns.lookup('local-dns-must-fail.invalid').then(() => 'resolved', e => e.code)
      const embedded = new dns.Resolver({ timeout: 200, tries: 1 })
      embedded.setServers(['127.0.0.11'])
      const embeddedLookup = await embedded.resolve4('embedded-dns-must-fail.invalid').then(() => 'resolved', e => e.code)
      const proxied = await new Promise((resolve, reject) => { h.get({ host: '127.0.0.1', port: 18991, path: 'http://remote-dns-proof.invalid/' }, res => { let body = ''; res.on('data', c => body += c); res.on('end', () => resolve(body)) }).on('error', reject) })
      setTimeout(() => { s.close(); console.log(JSON.stringify({ tcp, ipv6, lookup, embeddedLookup, proxied })) }, 250)
    }
    const direct = await nodeIn(id, '(' + directCode.toString() + ')()')
    assert.notEqual(direct.tcp, 'connected'); assert.notEqual(direct.ipv6, 'connected')
    assert.notEqual(direct.lookup, 'resolved'); assert.equal(direct.proxied, 'ready')
    assert.notEqual(direct.embeddedLookup, 'resolved')
    assert.equal(directTcp, 0); assert.equal(stunUdp, 0); assert.equal(dnsUdp, 0)
    assert.ok(destinations.some(v => v.name === 'browser-dns-proof.invalid' && v.type === 3))
    assert.ok(destinations.some(v => v.name === 'remote-dns-proof.invalid' && v.type === 3))
    await login.stop()
    assert.equal((await inspect(id)).State.Running, true)
    await run('docker', ['stop', id])
    await run('docker', ['start', id])
    let status
    for (let attempt = 0; attempt < 40; attempt++) {
      try { status = await browserControl(root, vm, 'status'); break } catch { await new Promise(r => setTimeout(r, 100)) }
    }
    assert.equal(status.ready, false)
    await assert.rejects(browserControl(root, vm, 'open'))
    assert.equal((await prepareBrowserEnvironment(root, vm)).ready, true)
    assert.equal(JSON.parse(fs.readFileSync(record)).browser_environment.container_id, id)
    await run('docker', ['stop', id])
    assert.equal((await syncBrowserEnvironment(root, { getProxyByIdWithAuth: () => ({ geo: { country_code: 'DE', region: 'Hesse', timezone: 'Europe/Berlin' } }) }, vm.id, { detect: false })).ok, true)
    vm = JSON.parse(fs.readFileSync(record))
    assert.equal((await prepareBrowserEnvironment(root, vm)).ready, true)
    vm = JSON.parse(fs.readFileSync(record)); const updated = await inspect(vm.browser_environment.container_id)
    assert.notEqual(updated.Id, id)
    assert.ok(updated.Config.Env.includes('LANG=en_US.UTF-8'))
    assert.ok(updated.Config.Env.includes('TZ=Europe/Berlin'))
    await run('docker', ['stop', updated.Id])
    report.push({ kernel, family, rfb, clipboard, cdp, direct, zero_direct_packets: true, same_container_login: true, stale_gate_rejected: true, stopped_environment_follows_proxy: true })
  }
  fs.writeFileSync(root + '/privacy-report.json', JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ root, namespace, report }))
} finally {
  unregister()
  closeDatabase()
  for (const socket of sockets) socket.destroy()
  proxy.close(); sink.close(); stun.close(); dnsSink.close(); web.close()
}
