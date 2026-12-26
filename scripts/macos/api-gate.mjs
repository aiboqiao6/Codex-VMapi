/** Public API-only gate. TLS terminates in the independent frpc https2http plugin. */
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function apiRouteAllowed(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/v1/')) return false
  const rawPath = raw.split(/[?#]/, 1)[0]
  if (/%(?:2e|2f|5c|25)/i.test(rawPath) || rawPath.includes('//')) return false
  try {
    const decoded = decodeURIComponent(rawPath)
    if (/[\\\x00-\x20\x7f]/.test(decoded)) return false
    if (decoded.split('/').some((part) => part === '.' || part === '..')) return false
    return new URL(raw, 'http://api-gate.invalid').pathname.startsWith('/v1/')
  } catch {
    return false
  }
}

function secretMatches(value, expected) {
  if (typeof value !== 'string' || !expected) return false
  const a = Buffer.from(value),
    b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function backendReady(host, port) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/health', timeout: 2000 }, (res) => {
      let data = ''
      res.on('data', (chunk) => {
        data += chunk
        if (data.length > 65536) req.destroy()
      })
      res.on('end', () => {
        try {
          const body = JSON.parse(data)
          resolve(res.statusCode === 200 && body.status === 'ok' && body.service === 'vm2api')
        } catch {
          resolve(false)
        }
      })
      res.once('error', () => resolve(false))
    })
    req.once('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.once('error', () => resolve(false))
  })
}

function upstreamHeaders(req) {
  const headers = { ...req.headers, 'x-forwarded-proto': 'https' }
  delete headers['x-vm2api-tunnel-health']
  return headers
}

export function createApiGateway({
  upstreamHost = '127.0.0.1',
  upstreamPort = 8787,
  healthToken = '',
  logger = (entry) => console.log(JSON.stringify(entry)),
} = {}) {
  const server = http.createServer(async (req, res) => {
    if (req.url === '/_tunnel_health' && secretMatches(req.headers['x-vm2api-tunnel-health'], healthToken)) {
      const upstream = await backendReady(upstreamHost, upstreamPort)
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, upstream }))
      return
    }
    const allowed = apiRouteAllowed(req.url)
    const started = Date.now()
    res.once('finish', () =>
      logger({
        event: 'request',
        method: req.method,
        path: allowed ? req.url.split('?')[0].slice(0, 128) : '/blocked',
        status: res.statusCode,
        duration_ms: Date.now() - started,
      }),
    )
    if (!allowed) {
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
    if (!apiRouteAllowed(req.url)) {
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.VM2API_TUNNEL_PORT || 8080)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid API tunnel port')
  const server = createApiGateway({ healthToken: process.env.VM2API_TUNNEL_HEALTH_TOKEN || '' })
  server.on('error', (error) => {
    console.error(JSON.stringify({ event: 'listener_error', code: error.code }))
    process.exitCode = 1
  })
  server.listen(port, '127.0.0.1', () =>
    console.log(JSON.stringify({ event: 'listening', host: '127.0.0.1', port, allowed: '/v1/*' })),
  )
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      server.close()
      setTimeout(() => server.closeAllConnections(), 4000).unref()
    })
}
