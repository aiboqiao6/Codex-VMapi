import { createHash } from 'node:crypto'

export const browserError = (status, message, code = 'ant_browser_error') =>
  Object.assign(new Error(message), { status, code })
export function assertBrowserVmId(id) {
  if (typeof id !== 'string' || !/^vm-\d{2,6}$/.test(id)) throw browserError(400, '账号 ID 无效')
}
const digest = (text) => createHash('sha256').update(text).digest('hex')
export const browserOwner = (gateway, id) => 'vm2api:' + gateway + ':' + id

/** Only switches supported by fingerprint-chromium. SMBIOS and RAM are not browser overrides. */
export function buildAntProfile(snapshot, { gateway, proxyUrl }) {
  const { vm, identity, proxy } = snapshot || {}
  assertBrowserVmId(vm?.id)
  if (vm.node_id || vm.codex_backend !== 'official_native') throw browserError(409, '仅支持本机 Docker 账号')
  if (!/^[a-f0-9]{32}$/i.test(identity?.machine_id || ''))
    throw browserError(409, '设备 machine-id 缺失或无效，请先检查硬件配置')
  const cores = Number(identity.logical_cpus)
  if (!Number.isInteger(cores) || cores < 1 || cores > 4096) throw browserError(409, '逻辑 CPU 数无效')
  try {
    new Intl.DateTimeFormat('en', { timeZone: vm.timezone }).format()
  } catch {
    throw browserError(409, '账号时区无效，请先设置时区')
  }
  if (!vm.timezone || !proxy?.url || !proxyUrl) throw browserError(409, '账号未绑定可用代理，禁止浏览器直连')
  let url
  try {
    url = new URL(proxyUrl)
  } catch {
    throw browserError(400, '代理地址无效')
  }
  if (!['socks5:', 'socks5h:', 'http:', 'https:'].includes(url.protocol))
    throw browserError(400, '不支持的浏览器代理协议')
  const owner = browserOwner(gateway, vm.id)
  const key = digest(owner),
    seed = (parseInt(digest(owner + ':' + identity.machine_id).slice(0, 8), 16) % 2147483646) + 1
  return {
    profile: {
      profileName: '网关 · ' + vm.id + (vm.name ? ' · ' + String(vm.name).slice(0, 64) : ''),
      userDataDir: 'vm2api-' + key.slice(0, 24),
      coreId: '',
      restoreLastSession: 'disabled',
      fingerprintArgs: [
        '--fingerprint=' + seed,
        '--fingerprint-brand=Chrome',
        '--fingerprint-platform=linux',
        '--fingerprint-hardware-concurrency=' + cores,
        '--lang=en-US',
        '--accept-lang=en-US,en',
        '--timezone=' + vm.timezone,
        '--window-size=1440,900',
        '--disable-non-proxied-udp',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--fingerprinting-canvas-image-data-noise',
        '--fingerprinting-client-rects-noise',
      ],
      proxyId: '',
      proxyConfig: proxyUrl.replace(/^socks5h:/, 'socks5:'),
      memoryLimitMb: 0,
      launchArgs: ['--disable-sync', '--no-first-run', 'about:blank'],
      tags: ['vm2api'],
      keywords: [owner],
      groupId: '',
    },
    autoLaunch: false,
  }
}

export const publicBrowserProfile = (profile) =>
  profile
    ? {
        profileId: profile.profileId,
        profileName: profile.profileName,
        running: profile.running === true,
        debugReady: profile.debugReady === true,
        coreId: profile.coreId || '',
      }
    : null

/** Ant owns cookies and browser storage. No account token is ever passed to Ant. */
export class AntBrowserService {
  constructor({ gateway, snapshot, ant, tunnel }) {
    Object.assign(this, { gateway, snapshot, ant, tunnel })
    this.locks = new Map()
  }
  async locked(id, action) {
    assertBrowserVmId(id)
    const previous = this.locks.get(id) || Promise.resolve()
    const pending = previous.catch(() => {}).then(action)
    this.locks.set(id, pending)
    try {
      return await pending
    } finally {
      if (this.locks.get(id) === pending) this.locks.delete(id)
    }
  }
  async find(id) {
    assertBrowserVmId(id)
    const result = await this.ant('/api/profiles')
    if (!Array.isArray(result.items)) throw browserError(502, 'Ant 返回的环境列表无效')
    const profiles = result.items.filter(
      (p) => Array.isArray(p.keywords) && p.keywords.includes(browserOwner(this.gateway, id)),
    )
    if (profiles.length > 1) throw browserError(409, '发现多个对应浏览器环境，请在 Ant 中移除重复的网关绑定关键词')
    return profiles[0] || null
  }
  async status(id) {
    const data = await this.snapshot(id)
    const profile = await this.find(id)
    return {
      connected: true,
      profile: publicBrowserProfile(profile),
      networkAllowed: data.network_allowed === true,
      hardware: {
        logicalCpus: data.identity.logical_cpus,
        deviceRamGb: data.identity.ram_gb,
        timezone: data.vm.timezone,
      },
      limitations:
        '浏览器映射 Linux、逻辑核心数、语言与时区；CPU 型号、RAM、MAC、主板和磁盘信息不能通过 Ant 完全复刻。浏览器 Cookie 与 Docker 客户端凭据分别保存。',
    }
  }
  async document(id) {
    const data = await this.snapshot(id)
    if (!data.network_allowed)
      throw browserError(503, '账号处于网络维护保护中，暂不导出或连接浏览器代理', 'account_network_hold')
    // Validate before opening a tunnel, then replace the Linux endpoint with a Mac loopback forward.
    buildAntProfile(data, { gateway: this.gateway, proxyUrl: data.proxy?.url })
    const proxyUrl = await this.tunnel(data.proxy, id)
    return { data, payload: buildAntProfile(data, { gateway: this.gateway, proxyUrl }) }
  }
  async export(id) {
    assertBrowserVmId(id)
    const { payload } = await this.document(id)
    return {
      payload,
      format: 'Ant POST /api/profiles',
      note: '此 JSON 是 Ant Launch API 请求体，含代理凭据。Mac 适配服务和代理隧道需保持运行。',
    }
  }
  sync(id) {
    return this.locked(id, () => this.syncUnlocked(id))
  }
  async syncUnlocked(id) {
    const previous = await this.find(id)
    if (previous?.running) throw browserError(409, '请先关闭此账号的浏览器窗口，再同步配置')
    const { payload } = await this.document(id)
    if (previous) {
      // Keep user-selected core/group and browser data; do not overwrite unrelated Ant environments.
      for (const key of ['userDataDir', 'coreId', 'groupId', 'memoryLimitMb'])
        if (previous[key] != null) payload.profile[key] = previous[key]
      const result = await this.ant('/api/profiles/' + encodeURIComponent(previous.profileId), 'PUT', payload)
      return { profile: publicBrowserProfile(result.profile), created: false }
    }
    const result = await this.ant('/api/profiles', 'POST', payload)
    return { profile: publicBrowserProfile(result.profile), created: true }
  }
  start(id) {
    return this.locked(id, async () => {
      const { data, payload } = await this.document(id)
      if (!data.network_allowed) throw browserError(503, '账号网络已暂停', 'account_network_hold')
      let profile = await this.find(id)
      if (
        profile?.running &&
        (profile.proxyConfig !== payload.profile.proxyConfig ||
          JSON.stringify(profile.fingerprintArgs) !== JSON.stringify(payload.profile.fingerprintArgs))
      )
        throw browserError(409, '运行中的浏览器配置与 Docker 不一致，请关闭浏览器后同步配置')
      if (!profile?.running) {
        await this.syncUnlocked(id)
        profile = await this.find(id)
      }
      return {
        profile: publicBrowserProfile(profile),
        launched: await this.ant('/api/launch', 'POST', { profileId: profile.profileId }),
      }
    })
  }
  stop(id) {
    return this.locked(id, async () => {
      const profile = await this.find(id)
      if (!profile) throw browserError(404, '尚未创建对应浏览器环境')
      await this.ant('/api/profiles/' + encodeURIComponent(profile.profileId) + '/stop', 'POST', {})
      return { stopped: true }
    })
  }
}
