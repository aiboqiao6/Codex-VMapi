import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { getVm, patchVmRecord } from '../vm/vm-registry.mjs'
import { isValidVmId } from '../vm/vm-file.mjs'
import { assertProxyEnvironment, proxyBindingHash } from '../browser/proxy-environment.mjs'
import { inspectBrowserContainer, browserControl } from '../browser/docker-browser.mjs'
import { nativeAccountUid } from '../vm/codex-account-container.mjs'
import { assertAccountNetworkAllowed } from './account-network-hold.mjs'
import { streamGoWorker } from './go-worker-client.mjs'

const starts = new Map(),
  children = new Map()
const failure = (code, message, status = 409) => Object.assign(new Error(message), { code, status })
export const bpsEnabled = (vm) => vm?.bps?.enabled === true
const supported = (vm) =>
  vm?.codex_backend === 'official_native' &&
  !vm.node_id &&
  vm.native_handoff_required === false &&
  vm.browser_environment?.schema === 1 &&
  vm.browser_environment.network_policy === 2

export function bpsPaths(root, vm) {
  if (!root || !isValidVmId(vm?.id)) throw failure('invalid_bps_account', '账号无效', 400)
  const base = path.join(root, 'vms', vm.id)
  return {
    base,
    run: path.join(base, 'run'),
    credential: path.join(base, 'cli-home/.bps-local/oauth.json'),
    socket: path.join(base, 'run/bps.sock'),
    token: path.join(base, 'run/internal.token'),
    config: path.join(base, 'run/bps-gateway.json'),
  }
}
function credentialReady(file) {
  try {
    const document = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (
      document.OPENAI_API_KEY ||
      (document.tokens && document.access_token) ||
      (document.token_type && String(document.token_type).toLowerCase() !== 'bearer')
    )
      return false
    const token = document.tokens?.access_token || document.access_token
    if (typeof token !== 'string' || !token || /[\s\x00\x7f]/.test(token)) return false
    let account = document.tokens?.account_id || document.account_id
    let expiry =
      typeof document.expires_at === 'number' ? document.expires_at * 1000 : Date.parse(document.expires_at || '')
    if (document.expires_at != null && (!Number.isFinite(expiry) || expiry <= 0)) return false
    if (document.expires_at == null && document.expires_in > 0) {
      const acquired = Date.parse(document.obtained_at || '')
      if (Number.isFinite(acquired) && Number.isFinite(document.expires_in) && document.expires_in <= 365 * 24 * 3600)
        expiry = acquired + document.expires_in * 1000
    }
    try {
      const jwt = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
      account ||= jwt['https://api.openai.com/auth']?.chatgpt_account_id
      if (Number.isFinite(jwt.exp) && (!Number.isFinite(expiry) || jwt.exp * 1000 < expiry)) expiry = jwt.exp * 1000
    } catch {
      /* Opaque tokens are supported by the independent BPS issuer. */
    }
    if (document.expires_in > 0 && !Number.isFinite(expiry)) return false
    return (
      typeof account === 'string' &&
      !!account &&
      !/[\r\n\x00]/.test(account) &&
      (!Number.isFinite(expiry) || expiry > Date.now())
    )
  } catch {
    return false
  }
}
export function bpsAccountView(root, vm) {
  return {
    enabled: bpsEnabled(vm),
    supported: supported(vm),
    credential_ready: credentialReady(bpsPaths(root, vm).credential),
  }
}
/** A live switch affects future admissions only. No container or process is stopped here. */
export function setBpsEnabled(root, id, document) {
  if (
    !document ||
    typeof document !== 'object' ||
    Array.isArray(document) ||
    Object.keys(document).some((key) => key !== 'enabled') ||
    typeof document.enabled !== 'boolean'
  )
    throw failure('invalid_bps_config', 'BPS 开关必须为布尔值', 400)
  const vm = getVm(root, id)
  if (!vm) throw failure('vm_not_found', '账号不存在', 404)
  if (document.enabled) {
    if (!supported(vm)) throw failure('unsupported_bps_account', 'BPS 需要带网络保护的本机 GPT Docker 环境')
    assertProxyEnvironment(vm)
    if (!credentialReady(bpsPaths(root, vm).credential))
      throw failure('bps_credentials_missing', '请先登录或导入独立 BPS OAuth')
  }
  patchVmRecord(root, id, { bps: { enabled: document.enabled } })
  return bpsAccountView(root, getVm(root, id))
}

export function bpsRpc(root, vm, action, { method = 'GET', body, timeoutMs = 45000, signal } = {}) {
  const paths = bpsPaths(root, vm)
  return new Promise((resolve, reject) => {
    let token
    try {
      token = fs.readFileSync(paths.token, 'utf8').trim()
    } catch (error) {
      reject(error)
      return
    }
    const req = http.request(
      {
        socketPath: paths.socket,
        path: action,
        method,
        signal,
        timeout: timeoutMs,
        headers: { 'content-type': 'application/json', 'x-kin-internal-token': token },
      },
      (res) => {
        const chunks = []
        let length = 0
        res.on('data', (chunk) => {
          length += chunk.length
          if (length > 1024 * 1024) req.destroy(new Error('BPS response too large'))
          else chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('end', () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString())
            if (res.statusCode !== 200 || value.ok !== true) {
              reject(
                failure(
                  value.error?.code || 'bps_operation_failed',
                  'BPS 操作失败，请检查独立授权及代理',
                  res.statusCode || 502,
                ),
              )
              return
            }
            resolve(value)
          } catch {
            reject(failure('bps_invalid_response', 'BPS 返回无效响应', 502))
          }
        })
      },
    )
    req.on('timeout', () => req.destroy(failure('bps_timeout', 'BPS 操作超时', 504)))
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
function releaseBinary(root, arch) {
  const base = path.join(root, 'share/bps-local/release')
  const release = JSON.parse(fs.readFileSync(path.join(base, 'release.json'), 'utf8'))
  const name = arch === 'arm64' ? 'bps-linux-arm64' : arch === 'x64' ? 'bps-linux-amd64' : ''
  const hash = release.files?.[name]
  if (release.schema !== 1 || !/^[a-f0-9]{64}$/.test(hash || ''))
    throw failure('bps_release_missing', 'BPS 运行器尚未安装', 503)
  const file = path.join(base, name)
  if (!fs.lstatSync(file).isFile() || crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hash)
    throw failure('bps_release_invalid', 'BPS 运行器校验失败', 503)
  return { file, hash }
}
function materialize(root, vm, binary) {
  const base = path.join(bpsPaths(root, vm).base, 'cli-home')
  const directory = path.join(base, '.kin/bps', binary.hash)
  ensureDirectories(root, directory, { exactNewMode: true })
  // mkdir's mode is filtered by the controller's umask (often 0077).
  // Only these code-only BPS directories need account-user traversal; retain
  // the existing home, .kin, run and credential directory permissions.
  for (const folder of [path.join(base, '.kin/bps'), directory]) fs.chmodSync(folder, 0o755)
  const target = path.join(directory, 'bps-gateway')
  if (!fs.existsSync(target)) fs.copyFileSync(binary.file, target, fs.constants.COPYFILE_EXCL)
  if (
    !fs.lstatSync(target).isFile() ||
    crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== binary.hash
  )
    throw failure('bps_release_invalid', '账号 BPS 运行器校验失败', 503)
  fs.chmodSync(target, 0o755)
  return '/home/kincli/.kin/bps/' + binary.hash + '/bps-gateway'
}
// Inspect each parent before creating children; never traverse an account symlink.
function ensureDirectories(root, target, { exactNewMode = false } = {}) {
  let current = path.resolve(root)
  for (const part of path.relative(current, target).split(path.sep)) {
    current = path.join(current, part)
    let created = false
    try {
      fs.mkdirSync(current, { mode: 0o755 })
      created = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (!fs.lstatSync(current).isDirectory() || fs.lstatSync(current).isSymbolicLink())
      throw failure('bps_unsafe_path', 'BPS 目录无效', 409)
    if (created && exactNewMode) fs.chmodSync(current, 0o755)
  }
}
export async function ensureBpsRuntime(exec, ops = {}) {
  const root = exec.projectRoot || path.dirname(path.dirname(path.dirname(exec.homeDir || '')))
  const id = exec.vmId || exec.vm?.id
  const key = root + '/' + id
  if (starts.has(key)) return starts.get(key)
  const promise = startRuntime(root, id, ops).finally(() => starts.delete(key))
  starts.set(key, promise)
  return promise
}
async function startRuntime(root, id, ops) {
  try {
    const vm = getVm(root, id)
    if (!supported(vm)) throw failure('unsupported_bps_account', 'BPS 需要带网络保护的本机 GPT Docker 环境')
    assertAccountNetworkAllowed(root, id)
    assertProxyEnvironment(vm)
    const info = await (ops.inspect || inspectBrowserContainer)(root, vm)
    if (!info?.State?.Running) throw failure('bps_environment_not_ready', '请先准备此账号的 Docker 环境')
    const state = await (ops.control || browserControl)(root, vm, 'status')
    if (!state?.ready) throw failure('bps_network_not_ready', '账号网络保护尚未就绪')
    const binary = (ops.release || releaseBinary)(root, process.arch)
    const paths = bpsPaths(root, vm)
    ensureDirectories(root, paths.run)
    if (!fs.lstatSync(paths.token).isFile() || fs.lstatSync(paths.token).isSymbolicLink())
      throw failure('bps_unsafe_path', 'BPS 内部凭据路径无效')
    const token = fs.readFileSync(paths.token, 'utf8').trim()
    // The Codex supervisor generates 24 random bytes (48 hex characters),
    // while other runtimes may use a different opaque token encoding. Reuse
    // the existing secret exactly; validate header safety rather than encoding.
    if (!token || token.length > 4096 || /[^\x21-\x7e]/.test(token))
      throw failure('bps_invalid_internal_token', 'BPS 内部认证令牌为空、过长或含有无效字符')
    const identity = crypto
      .createHash('sha256')
      .update(JSON.stringify([info.Id, proxyBindingHash(vm.proxy), binary.hash, token]))
      .digest('hex')
    try {
      const health = await (ops.rpc || bpsRpc)(root, vm, '/internal/health', { timeoutMs: 1000 })
      if (health.identity === identity) return { ok: true, backend: 'bps' }
      throw failure('bps_environment_changed', 'BPS 环境已变化，请停止该账号环境后重新准备')
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
    }
    const existing = children.get(root + '/' + id)
    if (existing && existing.exitCode == null && existing.signalCode == null)
      throw failure('bps_starting', 'BPS 正在启动，请稍后重试', 503)
    const executable = (ops.materialize || materialize)(root, vm, binary)
    const config = {
      socket_path: '/run/kin/bps.sock',
      auth_path: '/home/kincli/.bps-local/oauth.json',
      proxy_url: 'http://127.0.0.1:18991',
      internal_token: token,
      identity,
    }
    // Configuration has no external exit: all BPS traffic uses the fenced account proxy.
    const uid = nativeAccountUid(vm)
    ensureDirectories(root, paths.run)
    const temporary = paths.config + '.' + crypto.randomUUID()
    try {
      fs.writeFileSync(temporary, JSON.stringify(config), { mode: 0o600, flag: 'wx' })
      if (process.getuid?.() === 0) fs.chownSync(temporary, uid.uid, uid.gid)
      fs.renameSync(temporary, paths.config)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
    const child = (ops.spawn || spawn)(
      'docker',
      ['exec', '--user', uid.uid + ':' + uid.gid, info.Id, executable, '--config', '/run/kin/bps-gateway.json'],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    children.set(root + '/' + id, child)
    let spawnError = null,
      startupError = ''
    child.stderr?.on('data', (chunk) => {
      startupError = (startupError + chunk.toString()).slice(-4096)
    })
    child.once('error', (error) => {
      spawnError = error
    })
    for (let attempt = 0; attempt < 60; attempt++) {
      if (spawnError || child.exitCode != null || child.signalCode != null) break
      try {
        const health = await (ops.rpc || bpsRpc)(root, vm, '/internal/health', { timeoutMs: 1000 })
        if (health.identity === identity) return { ok: true, backend: 'bps' }
      } catch {
        /* The socket is not ready until this account's runner has bound it. */
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    // Classify bounded stderr without returning or logging its potentially secret contents.
    if (spawnError?.code === 'EACCES' || child.exitCode === 126 || /permission denied|EACCES/i.test(startupError))
      throw failure('bps_runtime_permission_denied', 'BPS 运行器目录或文件权限不足，请运行 BPS 权限修复脚本', 503)
    if (child.exitCode != null) {
      console.warn('[bps] runner exited', { vm_id: id, exit_code: child.exitCode, signal: child.signalCode })
      throw failure('bps_runtime_exited', 'BPS 运行器启动后退出（退出码 ' + child.exitCode + '）', 503)
    }
    throw failure('bps_runtime_unavailable', 'BPS 运行器未就绪', 503)
  } catch (error) {
    console.warn('[bps] runtime unavailable', { vm_id: id, code: error.code || error.name })
    return {
      ok: false,
      reason: error.code || 'bps_runtime_unavailable',
      message: error.status ? error.message : 'BPS 运行器启动失败，请检查运行器文件和账号环境',
    }
  }
}
export function bpsRequestError(body) {
  if (body?.previous_response_id) return 'BPS 需要每轮提交完整上下文，不支持 previous_response_id'
  if (body?.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some((tool) => tool?.type !== 'function')))
    return 'BPS 只支持客户端 function 工具，不支持托管搜索或图像生成'
  const inline = (value) => {
    if (!value || typeof value !== 'object') return false
    if (['input_image', 'image_url'].includes(value.type)) {
      const url = typeof value.image_url === 'string' ? value.image_url : value.image_url?.url
      if (typeof url !== 'string' || !url.startsWith('https://')) return true
    }
    return Object.values(value).some(inline)
  }
  if (inline(body?.input)) return 'BPS 图片输入只支持 HTTPS 图片 URL'
  return null
}
/** Use the existing SSE parser, cancellation, conversion and concurrency leases. */
export async function streamBpsKernel(options = {}) {
  const message = bpsRequestError(options.body)
  if (message)
    return {
      ok: false,
      status: 400,
      committed: false,
      body: { error: { code: 'bps_unsupported_request', message } },
      via: 'bps',
    }
  const root = options.exec.projectRoot,
    vm = options.exec.vm,
    paths = bpsPaths(root, vm)
  const result = await streamGoWorker({
    ...options,
    sseProtocol: 'responses',
    requestPath: '/internal/v1/codex/responses',
    exec: {
      ...options.exec,
      vm: { ...vm, runtime: { ...vm.runtime, worker_socket: paths.socket, worker_token_file: paths.token } },
    },
  })
  return { ...result, via: 'bps', backend: 'bps' }
}

/** The outer panel handler has already enforced operator role and VM ownership. */
export async function handleBpsRoute(req, res, url, { root, json, readBody }) {
  const match = url.pathname.match(/^\/api\/panel\/vms\/([^/]+)\/bps(?:\/(credential|login\/start|login\/cancel))?$/)
  if (!match) return false
  const [, id, action] = match
  try {
    if (!isValidVmId(id)) throw failure('vm_not_found', '账号不存在', 404)
    const vm = getVm(root, id)
    if (!vm) throw failure('vm_not_found', '账号不存在', 404)
    let data
    if (!action && req.method === 'PUT') data = setBpsEnabled(root, id, await readBody(req, 4096))
    else if (!action && req.method === 'GET') {
      data = bpsAccountView(root, vm)
      // Status reads never start a Docker process or send an upstream request.
      try {
        data.runtime = await bpsRpc(root, vm, '/internal/health', { timeoutMs: 750 })
      } catch {}
    } else if (
      (action === 'credential' && req.method === 'PUT') ||
      (['login/start', 'login/cancel'].includes(action) && req.method === 'POST')
    ) {
      const body = action === 'credential' ? await readBody(req, 256 * 1024) : undefined
      const ready = await ensureBpsRuntime({ projectRoot: root, vm, vmId: id })
      if (!ready.ok) throw failure(ready.reason, ready.message || 'BPS 运行器尚未就绪', 503)
      data = await bpsRpc(root, vm, '/internal/bps/' + action, {
        method: action === 'credential' ? 'PUT' : 'POST',
        body,
      })
    } else throw failure('method_not_allowed', '请求方法不支持', 405)
    return json(res, 200, { ok: true, data })
  } catch (error) {
    return json(res, error.status || 502, {
      ok: false,
      error: {
        code: error.code || 'bps_operation_failed',
        message: error.status ? error.message : 'BPS 操作失败，请检查环境后重试',
      },
    })
  }
}
