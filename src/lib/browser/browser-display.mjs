import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { createConnection } from 'node:net'
import path from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { getVm } from '../vm/vm-registry.mjs'
import { inspectBrowserContainer } from './docker-browser.mjs'
import { accountNetworkAllowed } from '../transport/account-network-hold.mjs'

const tickets = new Map()
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024
const BRIDGE_IO_TIMEOUT_MS = 10_000
const RECENT_TICKET_INSPECTION_MS = 2_000
const OUTPUT_HIGH_WATER_MARK = 256 * 1024
const OUTPUT_LOW_WATER_MARK = OUTPUT_HIGH_WATER_MARK / 2
const O_PATH = 0o10000000 // Linux open a path without opening the underlying socket.

export function validDisplayOrigin(req) {
  try {
    const origin = new URL(req.headers.origin)
    return ['http:', 'https:'].includes(origin.protocol) && origin.host === req.headers.host
  } catch {
    return false
  }
}

export function mintDisplayTicket(root, vm, owner, viewer = null, requestedAt = Math.floor(performance.now()), inspected = null) {
  if (viewer !== null && (typeof viewer !== 'string' || !/^[a-f0-9]{32}$/.test(viewer))) {
    throw Object.assign(new Error('预览标识无效'), { status: 400 })
  }
  const now = Date.now()
  for (const [id, value] of tickets) if (value.expires <= now) tickets.delete(id)
  if (tickets.size >= 256) throw Object.assign(new Error('远程显示连接已满'), { status: 429 })
  const ticket = crypto.randomBytes(32).toString('hex')
  tickets.set(ticket, {
    root,
    id: vm.id,
    owner,
    viewer,
    accountOwner: vm.owner_user_id || null,
    container: vm.browser_environment.container_id,
    requestedAt,
    inspection: inspected?.State?.Running && inspected.Id === vm.browser_environment.container_id
      ? { at: performance.now(), Id: inspected.Id, State: { Running: true }, Mounts: inspected.Mounts }
      : null,
    expires: now + 30_000,
  })
  return { ticket, expires_in: 30 }
}

export function takeDisplayTicket(ticket, root, id) {
  const entry = tickets.get(ticket)
  tickets.delete(ticket)
  return entry?.root === root && entry.id === id && entry.expires > Date.now() ? entry : null
}

// Run inside the account container. EOF on Docker stdin explicitly closes RFB.
function connectRfb() {
  const peer = require('node:net').connect(5900, '127.0.0.1')
  let stopping = false
  const stop = (exitCode = 0) => {
    if (stopping) return
    stopping = true
    process.exitCode = exitCode
    process.stdin.destroy()
    peer.destroy()
  }
  const startup = setTimeout(() => stop(1), 5_000).unref()
  peer.once('connect', () => clearTimeout(startup))
  peer.once('close', (failed) => {
    clearTimeout(startup)
    stop(failed ? 1 : 0)
  })
  peer.once('end', () => stop())
  peer.once('error', () => stop(1))
  process.stdin.once('end', () => stop())
  process.stdin.once('close', () => stop())
  process.stdin.once('error', () => stop(1))
  process.stdout.once('error', () => stop(1))
  process.stdin.pipe(peer, { end: false })
  peer.pipe(process.stdout, { end: false })
}

function closeBridge(child, exited) {
  // Close the local attachment first, allowing Docker to deliver EOF to the remote process.
  child.stdin.end()
  child.stdout.resume()
  const timer = setTimeout(() => {
    child.kill('SIGKILL')
    child.stdin.destroy()
    child.stdout.destroy()
  }, 1_000).unref()
  return exited.finally(() => clearTimeout(timer))
}

function startDockerBridge(container) {
  const child = spawn('docker', ['exec', '-i', container, 'node', '-e', '(' + connectRfb.toString() + ')()'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
  return { input: child.stdin, output: child.stdout, closed, close: () => closeBridge(child, closed), child }
}

async function openDisplaySocket(root, vm, info, signal) {
  const dir = path.resolve(root, 'vms', vm.id, 'run')
  const mount = info.Mounts?.some((m) => m.Type === 'bind' && m.Source === dir && m.Destination === '/run/kin')
  if (process.platform !== 'linux' || !mount) return null

  let file
  try {
    // The account owns the bind directory. Connect to the opened socket inode
    // so replacing the filename or adding a symlink cannot redirect the gateway.
    file = await open(path.join(dir, 'rfb.sock'), O_PATH | constants.O_NOFOLLOW)
    if (!(await file.stat()).isSocket()) return null
    signal.throwIfAborted()
    const peer = createConnection('/proc/self/fd/' + file.fd)
    const closed = new Promise((resolve) => peer.once('close', resolve))
    try {
      await once(peer, 'connect', { signal })
      return { input: peer, output: peer, closed, close: () => { peer.destroy(); return closed } }
    } catch (error) {
      peer.destroy()
      await closed
      throw error
    }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return null
    throw error
  } finally {
    void file?.close().catch(() => {})
  }
}

function rejectUpgrade(socket, status) {
  if (!socket.destroyed && !socket.writableEnded) {
    socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  }
}

export function createBrowserDisplay({
  root,
  handshakeTimeoutMs = 12_000,
  firstFrameTimeoutMs = 10_000,
  heartbeatMs = 5_000,
  heartbeatTimeoutMs = heartbeatMs * 3,
  warn = console.warn,
}) {
  const server = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    allowSynchronousEvents: false,
  })
  const active = new Map()

  function unchanged(grant) {
    const vm = getVm(root, grant.id)
    if (
      vm &&
      (vm.owner_user_id || null) === grant.accountOwner &&
      vm.browser_environment?.container_id === grant.container &&
      accountNetworkAllowed(root, vm.id)
    )
      return vm
    return null
  }

  function handleUpgrade(req, socket, head) {
    let url
    try {
      url = new URL(req.url, 'http://gateway')
    } catch {
      return false
    }
    const match = url.pathname.match(/^\/api\/panel\/vms\/([^/]+)\/browser\/display$/)
    if (!match) return false
    const grant = validDisplayOrigin(req) && takeDisplayTicket(url.searchParams.get('ticket'), root, match[1])
    if (!grant) {
      rejectUpgrade(socket, '403 Forbidden')
      return true
    }
    try {
      if (!unchanged(grant)) rejectUpgrade(socket, '403 Forbidden')
      else server.handleUpgrade(req, socket, head, (ws) => attach(ws, grant))
    } catch {
      socket.destroy()
    }
    return true
  }

  function attach(ws, grant) {
    const previous = active.get(grant.id)
    if (previous && (!previous.closing || previous.tied) && grant.requestedAt <= previous.grant.requestedAt) {
      if (grant.requestedAt === previous.grant.requestedAt && !previous.closing) {
        previous.tied = true
        previous.finish('simultaneous_preview')
      }
      ws.once('error', () => {})
      ws.terminate()
      return
    }

    let release
    const done = new Promise((resolve) => {
      release = resolve
    })
    const session = { grant, finish, done, closing: false }
    active.set(grant.id, session)
    const abort = new AbortController()
    let bridge, opening, firstFrame, watch, expiry, readTimeout, writeTimeout
    const setup = setTimeout(() => finish('upgrade_timeout'), handshakeTimeoutMs).unref()

    function finish(code) {
      if (session.closing) return
      session.closing = true
      abort.abort()
      clearTimeout(setup)
      clearTimeout(firstFrame)
      clearTimeout(expiry)
      clearTimeout(readTimeout)
      clearTimeout(writeTimeout)
      clearInterval(watch)
      ws.terminate()
      if (code) warn('[browser-display]', { vm_id: grant.id, code })

      const drained = bridge ? bridge.close() : opening
        ? opening.then((opened) => opened?.close(), () => {})
        : previous?.done
      void Promise.resolve(drained).then(() => {
        if (active.get(grant.id) === session) active.delete(grant.id)
        release()
      })
    }

    ws.once('close', () => finish())
    ws.once('error', () => finish('websocket_error'))
    ws.on('message', (data, binary) => {
      if (session.closing) return
      if (!bridge || !binary || bridge.input.writableLength + data.length > MAX_MESSAGE_BYTES)
        return finish('invalid_or_buffered_frame')
      if (!bridge.input.write(data)) {
        ws.pause()
        writeTimeout ??= setTimeout(() => finish('rfb_backpressure_timeout'), BRIDGE_IO_TIMEOUT_MS).unref()
      }
    })
    previous?.finish()
    void (async () => {
      try {
        // Drain the old attachment before starting another Docker exec for the same account.
        await previous?.done
        if (session.closing) return
        const vm = unchanged(grant)
        if (!vm) return finish()
        // A fresh ticket already checked the immutable container id and its labels.
        const inspection = grant.inspection
        const info = inspection && performance.now() - inspection.at < RECENT_TICKET_INSPECTION_MS
          ? inspection : await inspectBrowserContainer(root, vm, { signal: abort.signal })
        if (session.closing) return
        if (!info.State?.Running || !unchanged(grant)) return finish()
        opening = openDisplaySocket(root, vm, info, abort.signal)
        const direct = await opening
        if (session.closing) return
        bridge = direct ?? startDockerBridge(info.Id)
        const { input, output, child, closed } = bridge
        clearTimeout(setup)
        void closed.then(() => finish('rfb_bridge_closed'))
        child?.once('error', () => finish('rfb_bridge_error'))
        input.on('error', () => finish('rfb_input_error'))
        if (output !== input) output.on('error', () => finish('rfb_output_error'))
        firstFrame = setTimeout(() => finish('rfb_start_timeout'), firstFrameTimeoutMs).unref()
        expiry = setTimeout(() => finish(), 30 * 60_000).unref()
        let pingSentAt = null
        ws.on('pong', () => {
          pingSentAt = null
        })
        watch = setInterval(() => {
          try {
            if (!unchanged(grant)) return finish()
            // A paused or backed-up socket is covered by the I/O deadlines.
            if (ws.isPaused || readTimeout) {
              pingSentAt = null
              return
            }
            const now = performance.now()
            if (pingSentAt === null) {
              pingSentAt = now
              ws.ping()
            } else if (now - pingSentAt >= heartbeatTimeoutMs) {
              finish('heartbeat_timeout')
            }
          } catch {
            finish('display_watch_error')
          }
        }, heartbeatMs).unref()

        output.on('data', (data) => {
          if (session.closing || ws.readyState !== WebSocket.OPEN) return finish()
          clearTimeout(firstFrame)
          ws.send(data, { binary: true }, (error) => {
            if (error) return finish('websocket_write_error')
            if (!session.closing && readTimeout && ws.bufferedAmount <= OUTPUT_LOW_WATER_MARK) {
              clearTimeout(readTimeout)
              readTimeout = undefined
              output.resume()
            }
          })
          if (!readTimeout && ws.bufferedAmount >= OUTPUT_HIGH_WATER_MARK) {
            output.pause()
            readTimeout = setTimeout(() => finish('viewer_backpressure_timeout'), BRIDGE_IO_TIMEOUT_MS).unref()
          }
        })
        input.on('drain', () => {
          clearTimeout(writeTimeout)
          writeTimeout = undefined
          if (!session.closing) ws.resume()
        })
      } catch {
        finish('display_setup_failed')
      }
    })()
  }

  return { handleUpgrade }
}
