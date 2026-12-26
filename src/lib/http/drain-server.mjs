/** Stop admission, drain existing HTTP work, then close stalled connections at the deadline. */
export function drainHttpServer(server, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    const idleSweep = setInterval(() => server.closeIdleConnections?.(), 25)
    idleSweep.unref?.()
    const finish = (drained) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(idleSweep)
      resolve(drained)
    }
    const timer = setTimeout(() => {
      server.closeAllConnections?.()
      finish(false)
    }, timeoutMs)
    timer.unref?.()
    server.close(() => finish(true))
    server.closeIdleConnections?.()
  })
}
