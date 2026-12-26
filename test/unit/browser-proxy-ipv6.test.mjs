import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createBrowserProxy } from '../../src/lib/browser/browser-proxy.mjs'

const listen = (server, host) => new Promise((resolve, reject) => {
  server.once('error', reject); server.listen(0, host, () => { server.removeListener('error', reject); resolve() })
})
async function fixture(t, host) {
  const destinations = [], sockets = new Set()
  const upstream = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {})
    let phase = 0, buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      if (phase === 0 && buffer.length >= 3) {
        const size = 2 + buffer[1]; if (buffer.length < size) return
        buffer = buffer.subarray(size); socket.write(Buffer.from([5, 0])); phase = 1
      }
      if (phase === 1 && buffer.length >= 5) {
        const type = buffer[3], size = type === 3 ? 7 + buffer[4] : type === 1 ? 10 : 22
        if (buffer.length < size) return
        destinations.push({ type, host: type === 3 ? buffer.subarray(5, 5 + buffer[4]).toString() : buffer.subarray(4, size - 2).toString('hex') })
        buffer = buffer.subarray(size); socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); phase = 2
      }
      if (phase === 2 && buffer.includes(Buffer.from('\r\n\r\n'))) {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nproxied-v6'); phase = 3
      }
    })
  })
  await listen(upstream, host)
  const proxy = createBrowserProxy('socks5h://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + upstream.address().port)
  await listen(proxy, '127.0.0.1')
  t.after(() => { for (const socket of sockets) socket.destroy(); proxy.closeAllConnections(); proxy.close(); upstream.close() })
  const request = target => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: proxy.address().port, path: target, timeout: 2500 }, response => {
      let body = ''; response.on('data', c => body += c); response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('proxy timeout')))
  })
  const connect = target => new Promise((resolve, reject) => {
    const socket = net.connect(proxy.address().port, '127.0.0.1')
    socket.setTimeout(2500, () => socket.destroy(new Error('CONNECT timeout')))
    socket.on('error', reject)
    let buffer = '', connected = false
    socket.on('connect', () => socket.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n\r\n'))
    socket.on('data', data => {
      buffer += data
      if (!connected && buffer.includes('\r\n\r\n')) {
        if (!buffer.startsWith('HTTP/1.1 200')) { socket.destroy(); reject(new Error(buffer)); return }
        connected = true; buffer = ''; socket.write('GET / HTTP/1.1\r\nHost: vault.invalid\r\n\r\n')
      }
    })
    socket.on('end', () => resolve(buffer))
  })
  return { destinations, request, connect }
}

test('browser uses an IPv6 SOCKS upstream and leaves vault hostnames for proxy DNS', async t => {
  const { destinations, request } = await fixture(t, '::1')
  const result = await request('http://vault.invalid/identity')
  assert.equal(result.status, 200)
  assert.equal(result.body, 'proxied-v6')
  assert.deepEqual(destinations, [{ type: 3, host: 'vault.invalid' }])
})

test('IPv6 destination literals use SOCKS IPv6 address encoding instead of bracketed DNS names', async t => {
  const { destinations, request } = await fixture(t, '127.0.0.1')
  assert.equal((await request('http://[2001:db8::8]:8080/')).status, 200)
  assert.deepEqual(destinations, [{ type: 4, host: '20010db8000000000000000000000008' }])
})

test('HTTPS CONNECT preserves an IPv6 destination through the SOCKS tunnel', async t => {
  const { destinations, connect } = await fixture(t, '::1')
  assert.match(await connect('[2001:db8::8]:443'), /proxied-v6$/)
  assert.deepEqual(destinations, [{ type: 4, host: '20010db8000000000000000000000008' }])
})
