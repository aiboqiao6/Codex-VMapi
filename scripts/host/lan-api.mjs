/** Expose only the API on the Mac’s current private IPv4 network. */
import { execFile } from 'node:child_process'
import http from 'node:http'
import { BlockList, isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const readRoutes = new Set(['/v1/models', '/v1/usage', '/v1/responses'])
const writeRoutes = new Set([
  '/v1/chat/completions',
  '/v1/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/messages/count_tokens',
  '/v1/alpha/search',
  '/v1/images/generations',
  '/v1/images/edits',
])

export function apiRouteAllowed(method, raw, upgrade = false) {
  if (typeof raw !== 'string' || /[#\\\x00-\x20\x7f]/.test(raw)) return false
  const apiPath = raw.split('?', 1)[0]
  if (upgrade) return method === 'GET' && apiPath === '/v1/responses'
  return (method === 'GET' && readRoutes.has(apiPath)) || (method === 'POST' && writeRoutes.has(apiPath))
}

function upstreamHeaders(req) {
  const headers = { ...req.headers, 'x-forwarded-proto': 'http' }
  return headers
}

export function createApiGateway({
  upstreamHost = '127.0.0.1',
  upstreamPort = 8791,
  allowPeer = () => true,
  logger = (entry) => console.log(JSON.stringify(entry)),
} = {}) {
  const server = http.createServer((req, res) => {
    const allowed = apiRouteAllowed(req.method, req.url)
    if (!allowPeer(req.socket.remoteAddress) || !allowed) {
      res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end('{"error":"not_found"}')
      return
    }
    const proxy = http.request(
      { host: upstreamHost, port: upstreamPort, path: req.url, method: req.method, headers: upstreamHeaders(req) },
      (response) => {
        res.writeHead(response.statusCode || 502, response.headers)
        response.once('error', () => res.destroy())
        response.pipe(res)
      },
    )
    proxy.once('error', (error) => {
      logger({ event: 'upstream_error', code: error.code || 'unknown' })
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end('{"error":"upstream_unavailable"}')
      } else res.destroy()
    })
    req.once('aborted', () => proxy.destroy())
    req.once('error', () => proxy.destroy())
    res.once('close', () => {
      if (!res.writableFinished) proxy.destroy()
    })
    req.pipe(proxy)
  })
  server.requestTimeout = 0
  server.headersTimeout = 30000
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    if (!allowPeer(socket.remoteAddress) || !apiRouteAllowed(req.method, req.url, true)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const proxy = http.request({
      host: upstreamHost,
      port: upstreamPort,
      path: req.url,
      method: req.method,
      headers: upstreamHeaders(req),
    })
    proxy.once('upgrade', (response, peer, peerHead) => {
      const headers = Object.entries(response.headers)
        .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]))
        .join('\r\n')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n\r\n`)
      if (head.length) peer.write(head)
      if (peerHead.length) socket.write(peerHead)
      socket.once('close', () => peer.destroy())
      peer.once('close', () => socket.destroy())
      peer.on('error', () => socket.destroy())
      socket.on('error', () => peer.destroy())
      socket.pipe(peer)
      peer.pipe(socket)
    })
    proxy.once('response', (response) => {
      socket.write(`HTTP/1.1 ${response.statusCode || 502} Upstream Response\r\nConnection: close\r\n\r\n`)
      response.pipe(socket)
    })
    proxy.once('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'))
    socket.once('close', () => proxy.destroy())
    proxy.end()
  })
  return server
}

const privateAddresses = new BlockList()
privateAddresses.addSubnet('10.0.0.0', 8)
privateAddresses.addSubnet('172.16.0.0', 12)
privateAddresses.addSubnet('192.168.0.0', 16)

export function lanAddresses(interfaces, interfaceName) {
  const addresses = []
  for (const entry of interfaces[interfaceName] ?? []) {
    if (entry.internal || entry.family !== 'IPv4' || !isIPv4(entry.address)) continue
    if (!privateAddresses.check(entry.address)) continue
    const [address, bits] = entry.cidr?.split('/') ?? []
    const prefix = Number(bits)
    if (address === entry.address && Number.isInteger(prefix) && prefix >= 1 && prefix <= 32) {
      addresses.push({ address, prefix })
    }
  }
  return addresses
}

const run = promisify(execFile)

async function currentLanAddresses() {
  try {
    const { stdout } = await run('/sbin/route', ['-n', 'get', '-inet', 'default'], { timeout: 2000 })
    const interfaceName = stdout.match(/^\s*interface:\s+(\S+)/m)?.[1]
    return interfaceName ? lanAddresses(networkInterfaces(), interfaceName) : []
  } catch {
    // A disconnected Mac has no default route. Recheck when the network returns.
    return []
  }
}

function followLan(port) {
  const listeners = new Map()

  async function reconcile() {
    const desired = new Map((await currentLanAddresses()).map((entry) => [entry.address, entry]))
    for (const [address, listener] of listeners) {
      if (desired.get(address)?.prefix === listener.prefix) continue
      listener.server.close()
      listeners.delete(address)
      console.log(JSON.stringify({ event: 'lan_address_removed', address, port }))
    }
    for (const { address, prefix } of desired.values()) {
      if (listeners.has(address)) continue
      const subnet = new BlockList()
      subnet.addSubnet(address, prefix)
      const server = createApiGateway({
        allowPeer: (peer) => isIPv4(peer) && subnet.check(peer),
      })
      listeners.set(address, { server, prefix })
      server.on('error', (error) => {
        if (listeners.get(address)?.server === server) listeners.delete(address)
        console.error(JSON.stringify({ event: 'lan_listener_error', address, port, code: error.code }))
      })
      server.listen(port, address, () => console.log(JSON.stringify({ event: 'lan_api_listening', address, port })))
    }
    setTimeout(reconcile, 5000)
  }

  void reconcile()
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  followLan(8791)
}
