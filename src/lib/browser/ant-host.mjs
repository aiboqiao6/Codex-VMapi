import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import YAML from 'yaml'
import { assertBrowserVmId, browserError } from './ant-browser.mjs'

const sshConfig = path.join(os.homedir(), '.codex-vmapi/lima/codex-vmapi/ssh.config')
const sshArgs = [
  '-F',
  sshConfig,
  '-o',
  'ControlMaster=no',
  '-o',
  'ControlPath=none',
  '-o',
  'ConnectTimeout=5',
  '-o',
  'ServerAliveInterval=10',
  '-o',
  'ServerAliveCountMax=3',
]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const done = (result) => {
      socket.destroy()
      resolve(result)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(300, () => done(false))
  })
}

export function readBrowserSnapshot(script, id) {
  assertBrowserVmId(id)
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/ssh',
      [...sshArgs, 'lima-codex-vmapi', 'sudo', 'python3', '-', id],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 65536 },
      (error, stdout) => {
        if (error)
          return reject(
            browserError(
              error.code === 4 ? 404 : 502,
              error.code === 4 ? '账号不存在' : '读取 Docker 设备资料失败，请检查 Lima 连接',
            ),
          )
        try {
          const data = JSON.parse(stdout)
          if (!data.vm || !data.identity) throw new Error()
          resolve(data)
        } catch {
          reject(browserError(502, 'Docker 设备资料格式无效'))
        }
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(script)
  })
}

export async function authorizeGateway(token, gatewayUrl, fetcher = fetch) {
  let res
  try {
    res = await fetcher(gatewayUrl + '/api/panel/me', {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    })
  } catch {
    throw browserError(503, '网关暂时不可用，请稍后重试')
  }
  if (res.status === 401 || res.status === 403) throw browserError(401, '网关登录已过期，请重新登录')
  if (!res.ok) throw browserError(503, '网关暂时无法验证登录')
  const json = await res.json()
  if (json.ok === false) throw browserError(401, '网关登录无效')
  return json.data || json
}

export function createAntClient({
  configFile = path.join(os.homedir(), 'Library/Application Support/ant-browser/config.yaml'),
  fetcher = fetch,
} = {}) {
  return async (route, method = 'GET', body) => {
    let config
    try {
      config = YAML.parse(fs.readFileSync(configFile, 'utf8')).launch_server
    } catch {
      throw browserError(503, '找不到本机 Ant Browser 配置，请先启动 Ant')
    }
    const port = Number(config?.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw browserError(503, 'Ant Launch API 端口配置无效')
    const auth = config.auth || {},
      headers = { 'Content-Type': 'application/json' }
    if (auth.api_key) headers[auth.header || 'X-Ant-Api-Key'] = String(auth.api_key)
    let res, json
    try {
      res = await fetcher('http://127.0.0.1:' + port + route, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(route === '/api/launch' ? 90000 : 10000),
        redirect: 'error',
      })
      json = await res.json()
    } catch {
      throw browserError(503, 'Ant Browser 未响应，请确认应用已打开且 Launch API 已启用')
    }
    if (!res.ok || json.ok !== true)
      throw browserError(
        res.status >= 400 && res.status < 600 ? res.status : 502,
        'Ant 操作失败（HTTP ' + res.status + '），请在 Ant 中查看错误；网关继续运行',
      )
    return json
  }
}

/** Dedicated SSH forwards only. Never attaches to or terminates Lima's gateway connection. */
export class BrowserProxyTunnels {
  constructor(stateFile) {
    this.stateFile = stateFile
    this.entries = new Map()
    this.pending = new Map()
  }
  async ensure(proxy, vmId) {
    const key = String(proxy?.url || '')
    if (this.pending.has(key)) return this.pending.get(key)
    const pending = this.open(proxy, vmId)
    this.pending.set(key, pending)
    try {
      return await pending
    } finally {
      this.pending.delete(key)
    }
  }
  async open(proxy, vmId) {
    assertBrowserVmId(vmId)
    let url
    try {
      url = new URL(proxy.url)
    } catch {
      throw browserError(409, '账号代理地址无效')
    }
    if (!['socks5:', 'socks5h:', 'http:', 'https:'].includes(url.protocol) || !url.hostname || !url.port)
      throw browserError(409, '账号代理地址或端口无效')
    const hash = createHash('sha256').update(proxy.url).digest('hex')
    const port = 25000 + (parseInt(hash.slice(0, 8), 16) % 20000)
    const previous = this.entries.get(proxy.url)
    if (previous?.child.exitCode === null && previous.child.signalCode === null && (await portOpen(port)))
      return previous.url
    if (await portOpen(port)) throw browserError(409, '浏览器专用代理端口被其他程序占用，请检查端口 ' + port)
    const target = url.hostname.replace(/^\[|\]$/g, '')
    // OpenSSH forward syntax needs brackets around IPv6 literals. No shell expansion is used.
    const remoteHost = target.includes(':') ? '[' + target + ']' : target
    const child = spawn(
      '/usr/bin/ssh',
      [
        ...sshArgs,
        '-o',
        'ExitOnForwardFailure=yes',
        '-N',
        '-L',
        '127.0.0.1:' + port + ':' + remoteHost + ':' + url.port,
        'lima-codex-vmapi',
      ],
      { stdio: 'ignore' },
    )
    let spawnError = false
    child.once('error', () => {
      spawnError = true
    })
    url.hostname = '127.0.0.1'
    url.port = String(port)
    const entry = { child, url: url.toString().replace(/\/$/, ''), proxy: { id: proxy.id, url: proxy.url }, vmId }
    this.entries.set(proxy.url, entry)
    for (let i = 0; i < 60; i++) {
      await sleep(100)
      if (spawnError || child.exitCode !== null || child.signalCode !== null) break
      if (await portOpen(port)) {
        try {
          this.persist()
        } catch {
          child.kill()
          this.entries.delete(proxy.url)
          throw browserError(500, '无法保存浏览器代理隧道配置')
        }
        return entry.url
      }
    }
    child.kill()
    this.entries.delete(proxy.url)
    throw browserError(502, '浏览器代理隧道建立失败，未切换为直连')
  }
  persist() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 })
    const temp = this.stateFile + '.tmp'
    fs.writeFileSync(temp, JSON.stringify([...this.entries.values()].map((e) => ({ proxy: e.proxy, vmId: e.vmId }))), {
      mode: 0o600,
    })
    fs.renameSync(temp, this.stateFile)
  }
  async restore(snapshot) {
    let rows
    try {
      rows = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[ant-bridge] tunnel state unavailable')
      return
    }
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      try {
        const current = await snapshot(row.vmId)
        if (current.network_allowed && current.proxy?.url === row.proxy?.url) await this.ensure(row.proxy, row.vmId)
      } catch {
        console.warn('[ant-bridge] tunnel restore deferred')
      }
    }
  }
  close() {
    for (const entry of this.entries.values()) entry.child.kill()
  }
}
