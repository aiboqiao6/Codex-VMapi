/** Handle malformed HTTP without appending a second response to a live stream. */
export function installHttpClientErrorHandler(server, { log = value => console.error(value) } = {}) {
  const active = new WeakMap(), handled = new WeakSet()
  server.prependListener('request', (req, res) => {
    const socket = req.socket
    active.set(socket, (active.get(socket) || 0) + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      active.set(socket, Math.max(0, (active.get(socket) || 0) - 1))
    }
    res.once('finish', release); res.once('close', release)
  })
  server.on('clientError', (error, socket) => {
    if (!socket || handled.has(socket)) return
    handled.add(socket)
    // The peer has already abandoned an incomplete request. A new HTTP reply
    // cannot repair it and used to produce false gateway error reports.
    if (['ECONNRESET', 'EPIPE', 'HPE_INVALID_EOF_STATE'].includes(error?.code)) {
      socket.destroy(); return
    }
    const timedOut = error?.code === 'ERR_HTTP_REQUEST_TIMEOUT'
    const message = timedOut ? 'HTTP request timeout' : 'Malformed HTTP request'
    try { log(JSON.stringify({ event: 'http_client_error', code: error?.code || null,
      message, active_requests: active.get(socket) || 0 })) } catch {}
    if (!socket.writable || socket.destroyed || active.get(socket) > 0) {
      socket.destroy(); return
    }
    const status = timedOut ? '408 Request Timeout'
      : error?.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request'
    const body = JSON.stringify({ error: { type: 'invalid_request_error', message } }) + '\n'
    socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  })
}
