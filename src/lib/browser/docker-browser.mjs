import { invalidateVmSlotReadCache } from '../vm/vm-file.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readHostDeployment } from '../core/host-deployment.mjs'
import { getVm, patchVmRecord } from '../vm/vm-registry.mjs'
import { accountNetworkAllowed } from '../transport/account-network-hold.mjs'
import { probeStartupProxy } from '../vm/startup-proxy-probe.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'
import { assertProxyEnvironment, environmentFromProxyGeo, proxyBindingHash } from './proxy-environment.mjs'
import { pinProxyEndpoint, verifyBrowserNetworkFence, installBrowserNetworkFence, ensureBrowserNetwork, browserNetworkName } from './browser-network.mjs'
import { mintDisplayTicket } from './browser-display.mjs'
import { containerProxyUrl, writeCodexKernelConfig } from '../transport/codex-kernel-supervisor.mjs'
import { clearAccountLoginGuard } from '../admin/account-health-monitor.mjs'
import { markResidentAccountLogin } from '../pool/resident-account-policy.mjs'
import { nativeReleaseBridge } from '../transport/codex-native-release.mjs'
import { containerEnvironmentChanged, nativeAccountName, buildCodexAccountArgs, prepareAccountDirectories, nativeAccountUid, runNativeAccountOperation } from '../vm/codex-account-container.mjs'

const exec = promisify(execFile)
const error = (message, status = 409) => Object.assign(new Error(message), { status, code: 'browser_environment_error' })
export const hasDockerBrowser = vm => vm?.browser_environment?.schema === 1
/** Pin live supervisors; new starts use the verified adapter even with an older browser image. */
export function browserClientBridge(root, vm, runningEnvironment = null) {
  const legacy = '/opt/codex-bridge/codex-native-server.mjs'
  if (runningEnvironment) return runningEnvironment.bridge || legacy
  return nativeReleaseBridge(root, vm)
}
export function browserCatalog(root) {
  let record
  try { record = JSON.parse(fs.readFileSync(path.join(root, '.runtime/browser-images.json'), 'utf8')) }
  catch (e) { if (e.code === 'ENOENT') return []; throw e }
  if (record.schema !== 1 || !Array.isArray(record.images)) throw error('浏览器内核目录无效', 503)
  return record.images.filter(v => v && v.arch === process.arch &&
    v.network_policy === 2 && /^[a-z0-9][a-z0-9.-]{0,63}$/.test(v.id) && /^sha256:[a-f0-9]{64}$/.test(v.image) &&
    /^\/opt\/browser\/[a-z0-9/-]+$/.test(v.binary) && typeof v.version === 'string' && typeof v.name === 'string')
}
export function browserSelection(root, body) {
  const entry = browserCatalog(root).find(v => v.id === body?.kernel)
  if (!entry) throw error('所选浏览器内核尚未安装或不支持当前架构', 400)
  return { schema: 1, kernel: entry.id, name: entry.name, version: entry.version, arch: entry.arch,
    image: entry.image, binary: entry.binary, network_policy: 2, state: 'pending' }
}

export function assertStoppedLegacyBrowserSource(vm, info, namespace) {
  const labels = info?.Config?.Labels
  if (vm?.codex_backend !== 'official_native' || vm.status !== 'stopped' ||
      !['created', 'exited', 'dead'].includes(info?.State?.Status) || info.State.Running !== false ||
      !/^[a-f0-9]{64}$/.test(info.Id) || (vm.runtime?.container_id && vm.runtime.container_id !== info.Id) ||
      labels?.['vm2api.deployment'] !== namespace || labels?.['vm2api.account'] !== vm.id ||
      labels?.['vm2api.native.role'] !== 'codex-account-v1' || labels['vm2api.browser'] === '1')
    throw error('请先停止原账号 Docker，并确认容器属于当前账号')
}

async function inspectNamedContainer(name) {
  try {
    const result = await exec('docker', ['inspect', name], { timeout: 10000 })
    return JSON.parse(result.stdout)[0]
  } catch (cause) {
    if (!/No such (object|container)/i.test(String(cause.stderr))) throw error('无法检查容器', 503)
    return null
  }
}

/** Stage browser support without stopping, deleting, or starting a container. */
export async function stageLegacyDockerBrowser(root, vm, body, proxyPool) {
  if (hasDockerBrowser(vm)) return vm
  if (vm.codex_backend !== 'official_native' || vm.node_id || vm.claude_backend || vm.native_handoff_required !== false)
    throw error('仅支持已迁移的本机 Codex 账号')
  if (vm.status !== 'stopped') throw error('请在维护窗口停止原账号 Docker 后启用浏览器')
  const profile = readHostDeployment(root)
  if (profile?.mode !== 'active') throw error('服务尚未激活', 503)
  if (!vm.proxy?.id || !accountNetworkAllowed(root, vm.id)) throw error('请先为该账号绑定可用代理')
  const browser = browserSelection(root, body)
  const { nativeAccountName } = await import('../vm/codex-account-container.mjs')
  const source = await inspectNamedContainer(nativeAccountName(vm, profile))
  if (source) assertStoppedLegacyBrowserSource(vm, source, profile.namespace)
  const bindingHash = proxyBindingHash(vm.proxy)
  const environment = environmentFromProxyGeo(proxyPool?.proxyGeography?.(vm.proxy.id))
  return patchVmRecord(root, vm.id, (record) => {
    if (record.status !== 'stopped' || hasDockerBrowser(record) || proxyBindingHash(record.proxy) !== bindingHash)
      throw error('账号环境已变化，请刷新后重试')
    return {
      ...environment, timezone_source: 'proxy_geo', locale_source: 'proxy_geo', region_source: 'proxy_geo',
      fingerprint: { ...record.fingerprint, timezone: environment.timezone, locale: environment.locale },
      proxy_environment: { schema: 1, ...environment, proxy_id: record.proxy.id, binding_hash: bindingHash,
        synced_at: new Date().toISOString() },
      browser_environment: { ...browser, ...(source ? { legacy_source_id: source.Id } : {}) },
      kernel: 'ubuntu-24.04',
    }
  })
}

export function randomHardwareDraft() {
  const serial = crypto.randomBytes(8).toString('hex')
  const mac = crypto.randomBytes(6); mac[0] = (mac[0] & 252) | 2
  return { resources: { memory: '2g', docker_cpus: 2 }, identity: {
    hostname: 'desktop-' + serial.slice(0, 8), machine_id: crypto.randomBytes(16).toString('hex'),
    mac: [...mac].map(v => v.toString(16).padStart(2, '0')).join(':'),
    product_uuid: crypto.randomUUID(), product_serial: serial, disk_serial: crypto.randomBytes(10).toString('hex'),
  } }
}
export function assertBrowserContainer(vm, info, namespace) {
  const labels = info?.Config?.Labels
  if (!hasDockerBrowser(vm) || !info?.Id || info.Id !== vm.browser_environment.container_id ||
    info.Image !== vm.browser_environment.image || labels?.['vm2api.browser'] !== '1' ||
    labels?.['vm2api.deployment'] !== namespace || labels?.['vm2api.account'] !== vm.id)
    throw error('容器身份不符，拒绝操作现有容器')
}
const inspections = new Map()

export async function inspectBrowserContainer(root, vm, { signal } = {}) {
  signal?.throwIfAborted()
  if (!hasDockerBrowser(vm)) throw error('仅支持新建的浏览器环境')
  const profile = readHostDeployment(root)
  if (!profile || profile.mode !== 'active') throw error('服务尚未激活', 503)
  const id = vm.browser_environment.container_id
  if (!/^[a-f0-9]{64}$/.test(id || '')) throw error('请先准备 Docker 环境')
  let entry = inspections.get(id)
  if (!entry) {
    const controller = new AbortController()
    entry = { controller, callers: 0 }
    entry.result = exec('docker', ['inspect', id], { timeout: 10_000, killSignal: 'SIGKILL', signal: controller.signal })
      .then(({ stdout }) => JSON.parse(stdout)[0])
      .finally(() => { if (inspections.get(id) === entry) inspections.delete(id) })
    inspections.set(id, entry)
  }
  entry.callers++
  let onAbort
  try {
    const pending = signal ? Promise.race([entry.result, new Promise((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })]) : entry.result
    // Share the inspection, but validate its result for each account.
    const info = await pending
    assertBrowserContainer(vm, info, profile.namespace)
    return info
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    if (--entry.callers === 0 && inspections.get(id) === entry) {
      inspections.delete(id)
      entry.controller.abort()
    }
  }
}
export async function browserControl(root, vm, action, { inspected, signal = AbortSignal.timeout(15_000) } = {}) {
  if (!['status', 'open', 'close', 'login', 'login-cancel', 'import-auth'].includes(action))
    throw error('操作无效', 400)
  if (['open', 'login'].includes(action)) {
    assertProxyEnvironment(vm)
    if (!accountNetworkAllowed(root, vm.id)) throw error('账号网络保护已开启', 503)
  }
  const info = inspected || await inspectBrowserContainer(root, vm)
  if (!info.State?.Running) throw error('Docker 环境未运行')
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(error('环境管理进程尚未就绪或响应超时', 503))
    const req = http.request({
      socketPath: path.join(root, 'vms', vm.id, 'run/browser-control.sock'),
      path: '/' + action, method: 'POST', signal,
    }, res => {
      let data = ''
      res.on('data', chunk => {
        data += chunk
        if (data.length > 65_536) req.destroy(error('响应过大'))
      })
      res.once('error', unavailable)
      res.once('end', () => {
        try {
          const result = JSON.parse(data)
          res.statusCode === 200 ? resolve(result) : reject(error(result.error || '浏览器操作失败', 503))
        } catch {
          unavailable()
        }
      })
    })
    req.once('error', unavailable)
    req.end()
  })
}
const jobs = new Map()
export async function prepareBrowserEnvironment(root, vm, routing = {}) {
  const key = root + '/' + vm.id
  if (jobs.has(key)) return jobs.get(key)
  const profile = readHostDeployment(root)
  if (profile?.mode !== 'active') throw error('服务尚未激活', 503)
  const name = nativeAccountName(vm, profile)
  const job = runNativeAccountOperation(name, () => prepare(root, vm, routing, profile, name))
    .finally(() => jobs.delete(key))
  jobs.set(key, job); return job
}
async function waitForSupervisor(root, vm, inspected) {
  const signal = AbortSignal.timeout(15_000)
  for (let attempt = 0; attempt < 40 && !signal.aborted; attempt++) {
    try { return await browserControl(root, vm, 'status', { inspected, signal }) } catch {}
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  throw error('环境管理进程未就绪', 503)
}
async function prepare(root, vm, routing, profile, name) {
  if (vm.claude_backend || !hasDockerBrowser(vm) || vm.browser_environment.network_policy !== 2 || vm.node_id || vm.native_handoff_required !== false)
    throw error('仅允许准备已启用网络保护的新建本机环境')
  if (!accountNetworkAllowed(root, vm.id)) throw error('账号网络保护已开启', 503)
  const base = path.join(root, 'vms', vm.id)
  let info = await inspectNamedContainer(name)
  const legacySource = !!info && info.Id === vm.browser_environment.legacy_source_id
  if (legacySource) {
    assertStoppedLegacyBrowserSource(vm, info, profile.namespace)
  } else if (info) {
    if (!vm.browser_environment.container_id && ['pending', 'preparing', 'error'].includes(vm.browser_environment.state)) {
      assertBrowserContainer({ ...vm, browser_environment: { ...vm.browser_environment, container_id: info.Id } }, info, profile.namespace)
      vm.browser_environment = { ...vm.browser_environment, container_id: info.Id }
    } else assertBrowserContainer(vm, info, profile.namespace)
  }
  const upstream = hostProxyUrlForVm(vm)
  if (!upstream) throw error('请先绑定可用代理', 400)
  const proxyUrl = vm.proxy?.http_connect_supported ? upstream.replace(/^socks5h?:/i, 'http:') : upstream
  const selectedEndpoint = await pinProxyEndpoint(proxyUrl)
  let network
  if (info && !legacySource) {
    const name = info.HostConfig?.NetworkMode
    if (!['bridge', browserNetworkName(profile.namespace, 4), browserNetworkName(profile.namespace, 6)].includes(name)) throw error('容器网络身份不符', 503)
    network = JSON.parse((await exec('docker', ['network', 'inspect', name], { timeout: 10000 })).stdout)[0]
    if (!info.State?.Running && !network.IPAM?.Config?.some(item => item.Gateway && item.Gateway.includes(':') === (selectedEndpoint.family === 6))) {
      network = await ensureBrowserNetwork(profile.namespace, {family:selectedEndpoint.family})
    }
  } else {
    network = await ensureBrowserNetwork(profile.namespace, {family:selectedEndpoint.family})
  }
  vm.browser_environment = { ...vm.browser_environment, network_name: network.Name }
  const gateway = network.IPAM?.Config?.find(item => item.Gateway && item.Gateway.includes(':') === (selectedEndpoint.family === 6))?.Gateway
  if (!gateway) throw error('Docker 网络网关未就绪', 503)
  const endpoint = await pinProxyEndpoint(selectedEndpoint.url, { hostGateway: gateway })
  const running = !!info?.State?.Running
  const binding = proxyBindingHash(vm.proxy)
  const probe = await probeStartupProxy(root, vm.proxy.id, upstream, { kind: running ? 'transport' : 'geo' })
  if (!probe.ok) throw error('代理不可用，请检查出口后重试', 503)
  const current = getVm(root, vm.id)
  if (!current || proxyBindingHash(current.proxy) !== binding || !accountNetworkAllowed(root, vm.id))
    throw error('代理绑定或网络状态已变化，请重新准备环境', 409)
  if (!running) {
    const checked = await inspectNamedContainer(name)
    if (checked?.Id !== info?.Id || checked?.State?.Running ||
        !accountNetworkAllowed(root, vm.id) || proxyBindingHash(getVm(root, vm.id)?.proxy) !== binding)
      throw error('容器或代理状态已变化，请重试', 409)
    const geo = environmentFromProxyGeo(probe.geo)
    const update = { ...geo, timezone_source: 'proxy_geo', locale_source: 'proxy_geo', region_source: 'proxy_geo',
      fingerprint: { ...current.fingerprint, timezone: geo.timezone, locale: geo.locale },
      proxy_environment: { schema: 1, ...geo, proxy_id: vm.proxy.id, binding_hash: binding, synced_at: new Date().toISOString() } }
    patchVmRecord(root, vm.id, update)
    Object.assign(vm, update)
  }
  const environment = assertProxyEnvironment(vm)
  let installed
  try { installed = JSON.parse(fs.readFileSync(path.join(base, 'run/browser-environment.json'), 'utf8')) }
  catch (e) { if (e.code !== 'ENOENT') throw error('环境配置无效', 503) }
  const desired = { binary: vm.browser_environment.binary, upstream: endpoint.url, endpoint, network_policy: 2,
    environment: { timezone: environment.timezone, locale: environment.locale, region: environment.region, binding_hash: environment.binding_hash },
    bridge: browserClientBridge(root, vm, info?.State?.Running ? installed || {} : null),
    ...(info?.State?.Running ? (installed?.supervisor ? { supervisor: installed.supervisor } : {}) : { supervisor: 2 }),
    ...(info?.State?.Running && installed?.engine ? { engine: installed.engine } : {}) }
  if (!running || installed?.privacy_policy) desired.privacy_policy = running ? installed.privacy_policy : 1
  const changed = info && (JSON.stringify(installed) !== JSON.stringify(desired) ||
    (!running && (vm.hardware_restart_required || containerEnvironmentChanged(info, vm, base, profile))))
  if (info?.State?.Running && changed) throw error('请先停止环境，再应用新的代理与区域设置')
  if (info?.State?.Running) {
    const state = await waitForSupervisor(root, vm, info)
    if (state.ready) await verifyBrowserNetworkFence(vm, info, endpoint, { challenge: state.network_challenge })
    else await installBrowserNetworkFence(root, vm, info, endpoint, { challenge: state.network_challenge })
    return state.ready ? state : waitForSupervisor(root, vm, info)
  }
  let backup = null, started = false
  const original = structuredClone(vm.browser_environment)
  try {
    if (legacySource || changed || (info && info.Config?.Cmd?.at(-1) !== '/run/kin/browser-environment.py')) {
      if (legacySource) {
        const current = getVm(root, vm.id)
        assertStoppedLegacyBrowserSource(current, await inspectNamedContainer(name), profile.namespace)
      }
      backup = name + '-previous-' + info.Id.slice(0, 12) + '-' + Date.now()
      await exec('docker', ['rename', info.Id, backup], { timeout: 10000 })
      info = null
    }
    patchVmRecord(root, vm.id, { browser_environment: { ...vm.browser_environment, state: 'preparing' } })
    await prepareAccountDirectories(root, vm)
    writeCodexKernelConfig(root, vm, { routing, proxyUrl: upstream, proxyRequired: true, allowRuntimeWrite: true })
    fs.writeFileSync(path.join(base, 'run/browser-environment.json'), JSON.stringify(desired), { mode: 0o600 })
    fs.writeFileSync(path.join(base, 'run/browser-resolv.conf'), 'nameserver 127.0.0.1\noptions attempts:1 timeout:1\n', { mode: 0o644 })
    fs.chmodSync(path.join(base, 'run/browser-resolv.conf'), 0o644)
    const supervisor = path.join(base, 'run/browser-environment.py')
    const staged = supervisor + '.' + crypto.randomUUID()
    try {
      fs.copyFileSync(path.join(root, 'scripts/browser-environment.py'), staged, fs.constants.COPYFILE_EXCL)
      fs.chmodSync(staged, 0o755)
      fs.renameSync(staged, supervisor)
    } finally {
      fs.rmSync(staged, { force: true })
    }
    const { uid, gid } = nativeAccountUid(vm)
    for (const file of ['browser-environment.json', 'codex-kernel.json', 'internal.token'])
      if (process.getuid?.() === 0) fs.chownSync(path.join(base, 'run', file), uid, gid)
    fs.rmSync(path.join(base, 'run/browser-network-ready.json'), { force: true })
    if (vm.status === 'running') fs.writeFileSync(path.join(base, 'run/codex-enabled'), '1\n', { mode: 0o644 })
    else fs.rmSync(path.join(base, 'run/codex-enabled'), { force: true })
    let id = info?.Id
    if (info) await exec('docker', ['start', id], { timeout: 30000 })
    else {
      const args = buildCodexAccountArgs(root, vm, profile, routing)
      id = (await exec(args[0], args.slice(1), { timeout: 90000, maxBuffer: 8192 })).stdout.trim()
    }
    if (!/^[a-f0-9]{64}$/.test(id)) throw error('Docker 返回无效容器 ID', 503)
    started = true
    vm.browser_environment = { ...vm.browser_environment, container_id: id, state: 'preparing' }
    const runtime = { type: 'docker', native_namespace: profile.namespace, container: name, container_name: name, container_id: id,
      codex_kernel_socket: path.join(base, 'run/codex-kernel.sock'), worker_token_file: path.join(base, 'run/internal.token'), worker_run_dir: path.join(base, 'run') }
    patchVmRecord(root, vm.id, { browser_environment: vm.browser_environment, runtime })
    info = await inspectBrowserContainer(root, vm)
    const state = await waitForSupervisor(root, vm, info)
    await installBrowserNetworkFence(root, vm, info, endpoint, { challenge: state.network_challenge })
    const ready = await waitForSupervisor(root, vm, info)
    if (!ready.ready) throw error('环境网络保护尚未就绪', 503)
    vm.browser_environment.state = 'ready'
    delete vm.browser_environment.legacy_source_id
    patchVmRecord(root, vm.id, row => {
      row.browser_environment = vm.browser_environment
      if (vm.hardware_restart_required && JSON.stringify(row.machine) === JSON.stringify(vm.machine) &&
          JSON.stringify(row.fingerprint) === JSON.stringify(vm.fingerprint)) row.hardware_restart_required = false
    })
    return ready
  } catch (cause) {
    if (started) {
      try { await exec('docker', ['stop', '--time', '5', vm.browser_environment.container_id], { timeout: 15000 }) } catch {}
    }
    if (backup && !started) {
      try {
        let partial
        try { partial = JSON.parse((await exec('docker', ['inspect', name], { timeout: 10000 })).stdout)[0] }
        catch (inspectError) { if (!/No such (object|container)/i.test(String(inspectError.stderr))) throw inspectError }
        if (partial) {
          assertBrowserContainer({ ...vm, browser_environment: { ...vm.browser_environment, container_id: partial.Id } }, partial, profile.namespace)
          if (partial.State?.Running) throw error('容器已启动，已中止回滚', 409)
          await exec('docker', ['rename', partial.Id, name + '-failed-' + partial.Id.slice(0, 12) + '-' + Date.now()], { timeout: 10000 })
        }
        await exec('docker', ['rename', backup, name], { timeout: 10000 })
      } catch { console.warn('[docker-browser] stopped environment restore failed', { vm_id: vm.id }) }
    }
    patchVmRecord(root, vm.id, { browser_environment: { ...(started ? vm.browser_environment : original), state: 'error' } })
    console.warn('[docker-browser] preparation failed', { vm_id: vm.id, code: cause.code || 'prepare_failed' })
    throw error(cause.status ? cause.message : '环境准备失败，请检查 Docker 和网络隔离配置', 503)
  }
}
export async function handleDockerBrowserRoute(req, res, url, { root, json, routing, owner, readBody }) {
  const match = url.pathname.match(/^\/api\/panel\/vms\/([^/]+)\/browser\/(status|prepare|open|close|ticket|login|login-cancel)$/)
  if (!match) return false
  try {
    const vm = getVm(root, match[1])
    if (!vm) throw error('账号不存在', 404)
    if (!hasDockerBrowser(vm)) throw error('现有容器不支持此操作')
    const action = match[2]
    if (req.method !== (action === 'status' ? 'GET' : 'POST')) throw error('请求方法无效', 405)
    let result
    if (action === 'ticket') {
      const requestedAt = Math.floor(performance.now())
      const input = readBody ? await readBody(req, 1024) : {}
      const info = await inspectBrowserContainer(root, vm)
      if (!info.State?.Running) throw error('Docker 环境未运行')
      res.setHeader('Cache-Control', 'no-store')
      result = mintDisplayTicket(root, vm, owner, input?.viewer ?? null, requestedAt, info)
    } else if (['open', 'login', 'status'].includes(action)) {
      let info
      if (vm.browser_environment.container_id) {
        try {
          info = await inspectBrowserContainer(root, vm)
        } catch (cause) {
          if (!/No such (object|container)/i.test(String(cause.stderr))) throw cause
        }
      }
      const running = info?.State?.Running
      if (action === 'status') {
        result = running ? await browserControl(root, vm, action, { inspected: info }) : {
          ready: false, browser_open: false,
          state: vm.browser_environment.container_id ? 'stopped' : vm.browser_environment.state,
        }
      } else {
        // An unresponsive supervisor in an already running container is an error,
        // not an instruction to enter environment preparation again.
        if (running) await browserControl(root, vm, 'status', { inspected: info })
        const prepared = await prepareBrowserEnvironment(root, vm, routing)
        if (action === 'login' && !prepared.resident_supervisor)
          throw error('此容器需在维护窗口重新启动一次以加载官方登录入口')
        const target = getVm(root, vm.id)
        result = await browserControl(root, target, action, {
          inspected: target?.browser_environment?.container_id === info?.Id && running ? info : undefined,
        })
      }
    } else if (action === 'prepare') result = await prepareBrowserEnvironment(root, vm, routing)
    else result = await browserControl(root, vm, action)
    if (result.official_login?.status === 'completed') recordBrowserLogin(root, vm.id)
    const { network_challenge, ...visible } = result
    return json(res, 200, { ok: true, data: { ...visible,
      environment: { timezone: vm.proxy_environment?.timezone || null, locale: vm.proxy_environment?.locale || null, region: vm.proxy_environment?.region || null, source: 'proxy_geo' } } })
  } catch (e) { return json(res, e.status || 503, { ok: false, error: {
    code: e.body?.error?.code || e.code || 'browser_unavailable',
    message: e.body?.error ? '请求内容无效' : e.status ? e.message : 'Docker 浏览器暂不可用' } }) }
}


/** Consume each successful official login once, including across controller restarts. */
export function recordBrowserLogin(root, id) {
  const filename = path.join(root, 'vms', id, 'run/codex-login-completed')
  let receipt
  try { receipt = fs.readFileSync(filename, 'utf8') }
  catch (cause) { if (cause.code === 'ENOENT') return; throw cause }
  if (!/^[0-9a-f-]{36}$/.test(receipt)) return
  const vm = getVm(root, id)
  if (!vm || vm.browser_login_receipt === receipt) return
  invalidateVmSlotReadCache(root, id)
  clearAccountLoginGuard(root, id)
  patchVmRecord(root, id, (record) => {
    record.browser_login_receipt = receipt
    markResidentAccountLogin(record)
  })
}

/** A future account must explicitly stop its whole environment before changing its exit. Legacy accounts are untouched. */
export async function assertBrowserProxyMutable(root, ids) {
  for (const id of [...new Set(ids.filter(Boolean))]) {
    const vm = getVm(root, id)
    if (!hasDockerBrowser(vm) || !vm.browser_environment.container_id) continue
    let info
    try { info = await inspectBrowserContainer(root, vm) }
    catch (cause) {
      if (/No such (object|container)/i.test(String(cause.stderr))) continue
      throw cause
    }
    if (info.State?.Running) throw error('请先停止该账号的 Docker 环境，再更换代理或刷新区域信息')
  }
}
