import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'

/** Chromium does not support authenticated SOCKS. This loopback-only adapter preserves the same upstream. */
function createProxyTunnel(upstream) {
  const url = new URL(upstream)
  if (!['socks5:', 'socks5h:', 'http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported upstream')
  if (url.protocol.startsWith('socks')) url.protocol = 'socks5h:'
  const agent = url.protocol.startsWith('socks') ? new SocksProxyAgent(url, { timeout: 15000 }) : new HttpsProxyAgent(url, { timeout: 15000 })
  // This pinned socks-proxy-agent version retains URL brackets in its proxy
  // configuration. net.connect needs the bare IPv6 literal, with no DNS lookup.
  if (agent instanceof SocksProxyAgent && net.isIP(url.hostname.replace(/^\[|\]$/g, '')) === 6)
    agent.proxy.host = url.hostname.slice(1, -1)
  const tunnel = async (_req, host, port) => {
    const request = new EventEmitter()
    request.destroy = () => request.removeAllListeners()
    let status = 200
    request.on('proxyConnect', info => { status = info.statusCode })
    const socket = await agent.connect(request, { host, port, secureEndpoint: false })
    if (status !== 200) { socket.destroy(); throw new Error('Upstream CONNECT rejected') }
    request.emit('socket', socket)
    return socket
  }
  return tunnel
}
export function createBrowserProxy(upstream) {
  const tunnel = createProxyTunnel(upstream)
  const server = http.createServer(async (req, res) => {
    try {
      const target = new URL(req.url)
      if (target.protocol !== 'http:' || target.username || target.password) throw new Error('Invalid HTTP proxy request')
      const hostname = target.hostname.replace(/^\[|\]$/g, '')
      const socket = await tunnel(req, hostname, Number(target.port || 80))
      const headers = { ...req.headers }; delete headers['proxy-authorization']; delete headers['proxy-connection']
      const connection = new http.Agent({ keepAlive: false })
      connection.createConnection = () => socket
      const out = http.request({ host: hostname, port: Number(target.port || 80), method: req.method,
        path: target.pathname + target.search, headers, agent: connection }, reply => {
        res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); reply.on('end', () => connection.destroy())
      })
      out.on('error', () => { socket.destroy(); if (!res.headersSent) res.writeHead(502); res.end() })
      req.on('aborted', () => out.destroy()); req.pipe(out)
    } catch { res.writeHead(502); res.end() }
  })
  server.on('connect', async (req, socket, head) => {
    try {
      const target = new URL('http://' + req.url)
      const port = Number(target.port || 443)
      if (!target.hostname || target.username || target.password || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid CONNECT')
      const remote = await tunnel(req, target.hostname.replace(/^\[|\]$/g, ''), port)
      if (socket.destroyed) { remote.destroy(); return }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) remote.write(head)
      remote.on('error', () => socket.destroy()); socket.on('error', () => remote.destroy())
      socket.on('close', () => remote.destroy()); remote.on('close', () => socket.destroy())
      remote.pipe(socket); socket.pipe(remote)
    } catch { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') }
  })
  return server
}

/** Local SOCKS for the original OAuth worker; domains still resolve at the selected upstream. */
export function createBrowserSocksProxy(upstream) {
  const tunnel = createProxyTunnel(upstream)
  return net.createServer(async socket => {
    socket.on('error', () => {})
    socket.setTimeout(15000, () => socket.destroy())
    const read = async size => {
      while (true) {
        if (socket.destroyed || socket.readableEnded) throw new Error('SOCKS handshake closed')
        const value = socket.read(size)
        if (value) return value
        await new Promise((resolve, reject) => {
          const clear = () => { socket.off('readable', ready); socket.off('close', closed); socket.off('error', closed) }
          const ready = () => { clear(); resolve() }
          const closed = () => { clear(); reject(new Error('SOCKS handshake closed')) }
          socket.once('readable', ready); socket.once('close', closed); socket.once('error', closed)
        })
      }
    }
    try {
      const hello = await read(2)
      if (hello[0] !== 5 || !hello[1]) throw new Error('Invalid SOCKS handshake')
      if (!(await read(hello[1])).includes(0)) { socket.end(Buffer.from([5, 255])); return }
      socket.write(Buffer.from([5, 0]))
      const request = await read(4)
      if (request[0] !== 5 || request[1] !== 1 || request[2] !== 0) throw new Error('Unsupported SOCKS command')
      let host
      if (request[3] === 3) { const size = (await read(1))[0]; if (!size) throw new Error('Empty host'); host = (await read(size)).toString('utf8') }
      else if (request[3] === 1) host = [...await read(4)].join('.')
      else if (request[3] === 4) { const value = await read(16); host = Array.from({length: 8}, (_, i) => value.readUInt16BE(i * 2).toString(16)).join(':') }
      else throw new Error('Unsupported SOCKS address')
      const port = (await read(2)).readUInt16BE()
      if (!port || /[\x00-\x20\x7f]/.test(host)) throw new Error('Invalid SOCKS target')
      const remote = await tunnel(null, host, port)
      if (socket.destroyed) { remote.destroy(); return }
      socket.setTimeout(0); socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
      remote.on('error', () => socket.destroy()); socket.on('error', () => remote.destroy())
      remote.on('close', () => socket.destroy()); socket.on('close', () => remote.destroy())
      remote.pipe(socket); socket.pipe(remote)
    } catch { if (!socket.destroyed) socket.end(Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0])) }
  })
}
if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  createBrowserProxy(config.upstream).listen(18991, '127.0.0.1')
  if (config.engine === 'claude') createBrowserSocksProxy(config.upstream).listen(18992, '127.0.0.1')
}
