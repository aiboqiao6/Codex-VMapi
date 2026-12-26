/**
 * "Slot follows its proxy" timezone default.
 *
 * Auto-configured slots adopt the detected exit timezone at stopped startup.
 * A proxy's location does not determine the user's language or preferences.
 * Explicitly pinned zones remain operator-owned; running native clients keep
 * their current OS environment until the account is stopped.
 */
import { validTimezone } from '../core/timezone.mjs'
import { isLocalEgressProxy, localEgressIdForNode } from './egress.mjs'
import { slotHost } from './slot-host.mjs'
import { getVm, persistVmTimezone } from './vm-registry.mjs'
import { accountNetworkAllowed } from '../transport/account-network-hold.mjs'
import { usesOfficialNativeCodex } from '../transport/codex-native-mode.mjs'

/**
 * @param {object} opts
 * @param {boolean} opts.force  apply even over a manually pinned timezone
 * @param {boolean} opts.detect run a geo lookup when the proxy has no location yet
 * @param {boolean} opts.refreshGeo refresh an existing location at stopped startup
 * @returns {Promise<{ok: boolean, applied: boolean, timezone: string|null, reason: string|null}>}
 */
export async function syncVmTimezoneFromProxy(
  projectRoot,
  proxyPool,
  vmId,
  { force = false, detect = true, refreshGeo = false, proxyId = null, persist = true } = {},
) {
  const id = String(vmId || '').trim()
  if (!id || !proxyPool) return skip('vm_id_required')
  const vm = getVm(projectRoot, id)
  if (!vm) return skip('vm_not_found')
  if (vm.browser_environment?.schema === 1) {
    const { syncBrowserEnvironment } = await import('../browser/proxy-environment.mjs')
    return syncBrowserEnvironment(projectRoot, proxyPool, id, { proxyId, detect, refreshGeo, persist })
  }
  if (!force && !proxyPool.followProxyTimezoneEnabled()) return skip('follow_proxy_timezone_disabled')
  if (!force && vm.timezone_source === 'manual') return skip('timezone_pinned')
  detect = detect && accountNetworkAllowed(projectRoot, id)

  const bound = proxyId || vm.proxy?.id || null
  const boundRow = vm.proxy?.id === bound ? vm.proxy : { id: bound }
  const host = slotHost(vm)
  let timezone = ''
  const nodeRow = host.nodeId ? localEgressIdForNode(host.nodeId) : null
  if (bound && nodeRow && isLocalEgressProxy(boundRow) && proxyPool.getProxyByIdWithAuth?.(nodeRow)) {
    // The slot leaves from its own node: that VPS's local row carries its geo.
    timezone = proxyPool.proxyTimezone(nodeRow)
    if ((!timezone || refreshGeo) && detect) {
      const detected = await proxyPool.detectGeo(nodeRow, { force: refreshGeo })
      if (!detected?.ok) return skip(detected?.error || 'geo_lookup_failed')
      timezone = validTimezone(detected.geo?.timezone)
    }
  } else if (bound && host.nodeId && isLocalEgressProxy(boundRow)) {
    // No node row (local egress never seeded): ask the node's route directly.
    let url
    try {
      url = host.localExitProxyUrl(vm)
    } catch (err) {
      return skip(err?.code || 'node_egress_unavailable')
    }
    const exit = await proxyPool.exitGeo(`node:${host.nodeId}`, url, { detect, force: refreshGeo })
    if (!exit.ok) return skip(exit.error)
    timezone = validTimezone(exit.geo?.timezone)
  } else {
    timezone = bound ? proxyPool.proxyTimezone(bound) : proxyPool.timezoneForVm(id)
    if ((!timezone || refreshGeo) && detect && bound) {
      const detected = await proxyPool.detectGeo(bound, { force: refreshGeo })
      if (!detected?.ok) return skip(detected?.error || 'geo_lookup_failed')
      timezone = validTimezone(detected.geo?.timezone)
    }
  }
  if (!timezone) return skip('proxy_timezone_unknown')
  if (vm.timezone === timezone) {
    // Already aligned, but re-stamp the source so the panel stops showing the
    // zone as hand-pinned once the operator opted back into following.
    if (persist && force && vm.timezone_source !== 'proxy_geo') {
      persistVmTimezone(projectRoot, id, timezone, { source: 'proxy_geo' })
    }
    return { ok: true, applied: false, timezone, reason: 'already_current' }
  }
  if (!persist) return { ok: true, applied: true, timezone, reason: null }
  if (usesOfficialNativeCodex(vm) && vm.status === 'running')
    return { ok: false, applied: false, timezone, reason: 'timezone_requires_stopped_account' }
  const summary = persistVmTimezone(projectRoot, id, timezone, { source: 'proxy_geo' })
  if (!summary) return skip('persist_failed')
  return { ok: true, applied: true, timezone, reason: null }
}

/** Refresh the real exit at stopped startup; maintenance uses only cached data. */
export async function fillVmTimezoneFromExit(projectRoot, proxyPool, vmId) {
  const vm = getVm(projectRoot, vmId)
  if (!vm?.proxy?.id) return null
  return syncVmTimezoneFromProxy(projectRoot, proxyPool, vmId, vm.browser_environment?.schema === 1 ? { detect: false } : { refreshGeo: vm.status !== 'running' })
}

function skip(reason) {
  return { ok: false, applied: false, timezone: null, reason }
}
