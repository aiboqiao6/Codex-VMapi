import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { lookup } from 'node:dns/promises'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { yamlProxyError } from './proxy-yaml.mjs'
import { normalizeSocksHost } from './socks-address.mjs'

/** Allocate unused loopback ports without changing any existing listener. */
export async function allocateYamlPorts(count) {
  const servers = []
  try {
    const ports = []
    for (let i = 0; i < count; i++) {
      const server = net.createServer()
      servers.push(server)
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      ports.push(server.address().port)
    }
    return ports
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  }
}

function envValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
  const value = key ? String(env[key] || '').trim() : ''
  return value || null
}

/**
 * The source runner can reach clash on loopback, while the macOS/Windows
 * containers reach the same mixed port through their proxy environment. An
 * explicit KIN_LOCAL_PROXY_URL always wins.
 */
export function resolveLocalProxyUrl(env = process.env) {
  return (
    envValue(env, 'KIN_LOCAL_PROXY_URL') ||
    envValue(env, 'HTTPS_PROXY') ||
    envValue(env, 'HTTP_PROXY') ||
    envValue(env, 'ALL_PROXY') ||
    'http://127.0.0.1:51689'
  )
}

function localRelayProxy(localProxyUrl) {
  let relay
  try {
    relay = new URL(localProxyUrl)
  } catch {
    throw yamlProxyError('invalid_local_proxy_url', '本机代理地址必须是带端口的 HTTP 或 SOCKS5 URL')
  }
  const host = normalizeSocksHost(relay.hostname)
  const port = Number(relay.port)
  if (
    !['http:', 'https:', 'socks5:', 'socks5h:'].includes(relay.protocol) ||
    !host ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw yamlProxyError('invalid_local_proxy_url', '本机代理地址必须是带端口的 HTTP 或 SOCKS5 URL')
  }
  return {
    name: 'local-relay',
    type: relay.protocol.startsWith('socks5') ? 'socks5' : 'http',
    server: host,
    port,
    ...(relay.username
      ? {
          username: decodeURIComponent(relay.username),
          password: decodeURIComponent(relay.password || ''),
        }
      : {}),
    ...(relay.protocol === 'https:' ? { tls: true } : {}),
  }
}

export function yamlCoreConfig(rows, { localProxyUrl, logLevel = process.env.KIN_PROXY_CORE_LOG_LEVEL } = {}) {
  const bind = process.env.KIN_PROXY_CORE_BIND === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
  const descriptors = rows.map((row) => JSON.parse(row.native_config))
  const relays = new Map()
  for (const [i, descriptor] of descriptors.entries()) {
    if (descriptor.route_mode !== 'pool_proxy') continue
    const relay = rows[i].relay
    if (!descriptor.relay_proxy_id || !relay?.server || !relay.port)
      throw yamlProxyError('relay_unavailable', '无法解析中转节点，已停止建立连接')
    const name = 'relay-' + descriptor.relay_proxy_id
    relays.set(name, { ...relay, name, udp: false })
  }
  const useRelay = descriptors.some((descriptor) => descriptor.route_mode === 'local_proxy')
  const relayProxy = useRelay ? localRelayProxy(localProxyUrl || resolveLocalProxyUrl()) : null
  const level = ['silent', 'error', 'warning', 'info', 'debug'].includes(logLevel) ? logLevel : 'silent'
  return {
    'allow-lan': bind === '0.0.0.0',
    'bind-address': bind,
    mode: 'rule',
    'log-level': level,
    ipv6: false,
    'geo-auto-update': false,
    'find-process-mode': 'off',
    'external-controller': '',
    'external-controller-unix': '',
    profile: { 'store-selected': false, 'store-fake-ip': false },
    proxies: [
      ...(relayProxy ? [relayProxy] : []),
      ...relays.values(),
      ...rows.map((row, index) => {
        const descriptor = descriptors[index]
        return {
          ...descriptor.node,
          name: `out-${row.id}`,
          udp: false,
          ...(descriptor.route_mode === 'local_proxy' ? { 'dialer-proxy': 'local-relay' } : {}),
          ...(descriptor.route_mode === 'pool_proxy' ? { 'dialer-proxy': 'relay-' + descriptor.relay_proxy_id } : {}),
        }
      }),
    ],
    listeners: rows.map((row) => ({
      name: `in-${row.id}`,
      type: 'mixed',
      listen: bind,
      port: row.port,
      proxy: `out-${row.id}`,
      udp: false,
      users: [{ username: row.username, password: row.password }],
    })),
    rules: ['MATCH,REJECT'],
  }
}

/**
 * Mihomo uses its own DNS stack for outbound proxy servers and cannot reliably
 * resolve Docker host aliases. Resolve the local relay once on the Node side.
 */
export async function yamlCoreConfigForRows(rows, { localProxyUrl, resolveHost = lookup, ...configOptions } = {}) {
  const config = yamlCoreConfig(rows, { localProxyUrl, ...configOptions })
  const relay = config.proxies.find((proxy) => proxy.name === 'local-relay')
  if (!relay || net.isIP(relay.server)) return config
  try {
    const resolved = await resolveHost(relay.server, { family: 4 })
    const address = typeof resolved === 'string' ? resolved : resolved?.address
    if (!address) throw new Error('empty address')
    relay.server = address
    return config
  } catch {
    throw yamlProxyError(
      'local_proxy_dns_failed',
      '无法解析本机代理地址，请检查 KIN_LOCAL_PROXY_URL 或容器 hosts 配置',
      503,
    )
  }
}

function listens(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const finish = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(250, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** Readiness requires the generated SOCKS credentials, never just an open TCP port. */
function authenticates(row) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: row.port })
    let pending = Buffer.alloc(0)
    let phase = 'method'
    let finished = false
    const finish = (ok) => {
      if (finished) return
      finished = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(300, () => finish(false))
    socket.once('error', () => finish(false))
    socket.once('close', () => finish(false))
    socket.once('connect', () => socket.write(Buffer.from([5, 1, 2])))
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk])
      if (pending.length < 2) return
      if (phase === 'method') {
        if (pending[0] !== 5 || pending[1] !== 2) return finish(false)
        phase = 'auth'
        pending = Buffer.alloc(0)
        const user = Buffer.from(row.username)
        const password = Buffer.from(row.password)
        socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]))
      } else finish(pending[0] === 1 && pending[1] === 0)
    })
  })
}

/** One immutable process per imported batch. Imports never reload existing batches. */
export class YamlProxyCore {
  constructor({ dataDir, bin, spawnProcess = spawn, startupMs = 8000, retryMs = 1000 } = {}) {
    this.dataDir = dataDir
    this.bin = bin
    this.spawnProcess = spawnProcess
    this.startupMs = startupMs
    this.retryMs = retryMs
    this.batches = new Map()
    this.starts = new Map()
  }

  resolveBin() {
    const candidates = [
      this.bin,
      process.env.KIN_PROXY_CORE_BIN,
      path.resolve(this.dataDir, '../bin/mihomo'),
      path.join(this.dataDir, 'node-adapter/mihomo'),
    ]
    for (const candidate of candidates.filter(Boolean)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        return path.resolve(candidate)
      } catch {
        /* next candidate */
      }
    }
    throw yamlProxyError(
      'proxy_core_missing',
      '未找到独立代理内核，请配置 KIN_PROXY_CORE_BIN 指向 Mihomo 可执行文件',
      503,
    )
  }

  async ensure(batch, rows) {
    if (this.starts.has(batch)) return this.starts.get(batch)
    const start = this.start(batch, rows)
    this.starts.set(batch, start)
    try {
      return await start
    } finally {
      this.starts.delete(batch)
    }
  }

  async start(batch, rows) {
    if (!/^[a-f0-9]{32}$/.test(batch) || !rows.length) throw yamlProxyError('invalid_proxy_batch', '代理批次无效')
    const existing = this.batches.get(batch)
    if (existing?.child?.exitCode === null && existing.child.signalCode === null && !existing.child.killed)
      return { ok: true, reused: true }
    if ((await Promise.all(rows.map((row) => listens(row.port)))).some(Boolean)) {
      return { ok: false, error: 'proxy_core_port_in_use' }
    }
    if (existing?.stopped) return { ok: false, error: 'proxy_core_stopped' }
    const bin = this.resolveBin()
    const dir = path.join(this.dataDir, 'yaml-proxies', batch)
    const configPath = path.join(dir, 'config.json')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temporary = `${configPath}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(await yamlCoreConfigForRows(rows)), { mode: 0o600 })
    fs.renameSync(temporary, configPath)
    // Core env is deliberately independent of the desktop's proxy variables.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|all|no)_proxy$/i.test(key)))
    const entry = existing || { rows, child: null, stopped: false, supervised: false, failures: 0, timer: null }
    clearTimeout(entry.timer)
    this.batches.set(batch, entry)
    try {
      const child = this.spawnProcess(bin, ['-d', dir, '-f', configPath], { env, stdio: 'ignore' })
      entry.child = child
      let failed = false
      child.once('error', () => {
        failed = true
      })
      child.once('exit', (code, signal) => {
        if (!entry.stopped && entry.supervised) {
          console.warn('[proxy-yaml] core exited', { batch, exit_code: code, signal })
          this.retry(batch, entry)
        }
      })
      const deadline = Date.now() + this.startupMs
      while (Date.now() < deadline) {
        if (failed || child.exitCode !== null || child.signalCode !== null) break
        if ((await Promise.all(rows.map(authenticates))).every(Boolean)) {
          // Allow early config/port failures to surface before declaring readiness.
          await delay(80)
          if (child.exitCode !== null || child.signalCode !== null || failed) break
          if (entry.stopped) return { ok: false, error: 'proxy_core_stopped' }
          entry.supervised = true
          entry.failures = 0
          child.unref()
          return { ok: true }
        }
        await delay(80)
      }
      if (entry.supervised) {
        if (entry.child?.exitCode === null && !entry.child.killed) entry.child.kill('SIGTERM')
        this.retry(batch, entry)
      } else this.stop(batch)
      return { ok: false, error: 'proxy_core_start_failed' }
    } catch {
      if (entry.supervised) this.retry(batch, entry)
      else this.stop(batch)
      throw yamlProxyError('proxy_core_start_failed', '独立代理内核启动失败，请检查节点配置及内核版本', 503)
    }
  }

  retry(batch, entry) {
    if (entry.stopped) return
    clearTimeout(entry.timer)
    const waitMs = Math.min(30000, this.retryMs * 2 ** Math.min(entry.failures++, 5))
    entry.timer = setTimeout(async () => {
      try {
        const ready = await this.ensure(batch, entry.rows)
        if (!ready.ok) this.retry(batch, entry)
      } catch {
        this.retry(batch, entry)
      }
    }, waitMs)
    entry.timer.unref()
  }

  // Keep the running batch intact, but exclude retired listeners on a future retry.
  retireListener(batch, id) {
    const entry = this.batches.get(batch)
    if (entry) entry.rows = entry.rows.filter(row => row.id !== id)
  }

  async restart(batch, rows) {
    const child = this.batches.get(batch)?.child
    this.stop(batch)
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      await Promise.race([exited, delay(2000)])
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          /* process already gone */
        }
        await Promise.race([exited, delay(1000)])
      }
      // Let the listener and upstream sockets fully settle before the next
      // process performs its initial proxy health checks.
      await delay(500)
    }
    return this.ensure(batch, rows)
  }

  stop(batch) {
    const entry = this.batches.get(batch)
    if (!entry) return
    entry.stopped = true
    clearTimeout(entry.timer)
    if (entry.child?.exitCode === null && !entry.child.killed) entry.child.kill('SIGTERM')
    this.batches.delete(batch)
  }
}
