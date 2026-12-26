import { isDeepStrictEqual } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { validTimezone } from '../core/timezone.mjs'
import { accountNetworkAllowed } from '../transport/account-network-hold.mjs'
import { probeStartupProxy } from './startup-proxy-probe.mjs'
import { isLocalEgressProxy } from './egress.mjs'
import { hostProxyUrlForVm } from './slot-host.mjs'
import { persistVmTimezone } from './vm-registry.mjs'
import { isValidVmId } from './vm-file.mjs'

const failed = (reason,probeError='') => ({
  ok: false,
  code: 'native_exit_geo_unverified',
  reason,
  error: '无法确认出口属地，客户端未启动，请检查代理后重试',
  ...(/^[a-z][a-z0-9_]{1,80}$/.test(String(probeError).split(':')[0]) ? {probe_code:String(probeError).split(':')[0]} : {}),
})
const held = () => ({ ok: false, code: 'account_network_hold', error: '账号网络保护已开启' })

/** All stopped native-client starts, including reload/recovery, verify the bound exit afresh. */
export async function verifyNativeAccountGeography(vm, root, { lookup } = {}) {
  if (typeof root !== 'string' || !isValidVmId(vm?.id)) return failed('invalid_account')
  if (!accountNetworkAllowed(root, vm?.id)) return held()
  try {
    const recordPath = path.join(root, 'vms', `${vm.id}.json`)
    // Bypass mtime-based caches: two binding changes can share a filesystem timestamp.
    const current = JSON.parse(fs.readFileSync(recordPath, 'utf8'))
    if (!current?.proxy?.id || !isDeepStrictEqual(current.proxy, vm.proxy)) return failed('proxy_binding_changed')
    const proxy = hostProxyUrlForVm(current)
    if (!proxy && !isLocalEgressProxy(current.proxy)) return failed('proxy_required')
    const result = await (lookup ? lookup(proxy) : probeStartupProxy(root,current.proxy.id,proxy))
    if (!accountNetworkAllowed(root, vm.id)) return held()
    if (!result?.ok) return failed('geo_lookup_failed',result?.error)
    const timezone = validTimezone(result.geo?.timezone)
    if (!timezone) return failed('proxy_timezone_unknown')
    const latest = JSON.parse(fs.readFileSync(recordPath, 'utf8'))
    if (
      !latest ||
      !isDeepStrictEqual(latest.proxy, current.proxy) ||
      latest.timezone !== current.timezone ||
      latest.timezone_source !== current.timezone_source
    )
      return failed('account_changed_during_lookup')
    if (latest.timezone_source !== 'manual' && latest.timezone !== timezone) {
      if (!persistVmTimezone(root, vm.id, timezone, { source: 'proxy_geo' })) return failed('persist_failed')
      latest.timezone = timezone
      latest.timezone_source = 'proxy_geo'
      if (latest.fingerprint && typeof latest.fingerprint === 'object') latest.fingerprint.timezone = timezone
    }
    vm.timezone = latest.timezone
    vm.timezone_source = latest.timezone_source
    vm.fingerprint = latest.fingerprint
    return { ok: true, timezone: vm.timezone }
  } catch {
    // Geo errors may include private proxy URLs; return only a stable local code.
    return failed('geo_verification_failed')
  }
}
