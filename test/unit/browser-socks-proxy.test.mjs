import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { once } from 'node:events'
import { createBrowserSocksProxy } from '../../src/lib/browser/browser-proxy.mjs'

test('Claude SOCKS loopback preserves unresolved domains through the selected HTTP upstream', async () => {
  const sockets = new Set(), authorities = []
  const upstream = http.createServer()
  upstream.on('connect', (req, socket) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket))
    authorities.push(req.url)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.on('data', data => socket.write(data))
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  const proxy = createBrowserSocksProxy('http://127.0.0.1:' + upstream.address().port)
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening')
  const client = net.connect(proxy.address().port, '127.0.0.1'); await once(client, 'connect')
  const read = async n => { let value; while (!(value = client.read(n))) await once(client, 'readable'); return value }
  try {
    client.write(Buffer.from([5])); client.write(Buffer.from([1, 0]))
    assert.deepEqual(await read(2), Buffer.from([5, 0]))
    const name = Buffer.from('nonexistent-proxy-only.invalid')
    client.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([1, 187])]))
    assert.equal((await read(10))[1], 0)
    client.write('hello'); assert.equal((await read(5)).toString(), 'hello')
    assert.deepEqual(authorities, ['nonexistent-proxy-only.invalid:443'])
  } finally {
    client.destroy(); for (const socket of sockets) socket.destroy()
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => upstream.close(resolve))])
  }
})
