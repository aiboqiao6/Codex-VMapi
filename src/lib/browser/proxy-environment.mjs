import crypto from 'node:crypto'
import { validTimezone } from '../core/timezone.mjs'
import { getVm, patchVmRecord } from '../vm/vm-registry.mjs'
import { accountNetworkAllowed } from '../transport/account-network-hold.mjs'
import { proxyGeoForEnvironment } from '../vm/proxy-geo.mjs'

const fail = message => Object.assign(new Error(message), { status: 409, code: 'proxy_environment_unknown' })
export function proxyBindingHash(proxy) {
  return crypto.createHash('sha256').update(JSON.stringify([proxy?.id, proxy?.scheme, proxy?.host,
    proxy?.port, proxy?.url, proxy?.username, proxy?.password, proxy?.http_connect_supported === true])).digest('hex')
}
// A country gives a default locale, never a precise user location.
function regionLocale(country) {
  const language = new Intl.Locale('und-' + country).maximize().language
  if (!/^[a-z]{2}$/.test(language || '')) throw fail('代理区域缺少可用语言')
  return language + '_' + country + '.UTF-8'
}
export function environmentFromProxyGeo(geo) {
  const country = typeof geo?.country_code === 'string' ? geo.country_code.trim().toUpperCase() : ''
  if (!/^[A-Z]{2}$/.test(country)) throw fail('代理缺少国家信息')
  const timezone = validTimezone(geo?.timezone)
  if (!timezone) throw fail('代理缺少有效时区')
  const locale = regionLocale(country)
  const region = typeof geo?.region === 'string' ? geo.region.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128) : ''
  return { timezone, locale, region: country + (region ? '/' + region : ''), country_code: country }
}
export function assertProxyEnvironment(vm) {
  const env = vm?.proxy_environment
  if (!env || (env.locale !== 'en_US.UTF-8' && env.locale !== regionLocale(env.country_code)) || env.schema !== 1 || env.proxy_id !== vm.proxy?.id ||
      env.binding_hash !== proxyBindingHash(vm.proxy) ||
      !['timezone', 'locale', 'region'].every(key => env[key] === vm[key]))
    throw fail('请先绑定并同步代理的时区、区域和语言')
  return env
}
function geoOf(row) {
  return proxyGeoForEnvironment(row)
}
/** Cold starts recheck this binding before publishing container settings. */
export async function syncBrowserEnvironment(root, pool, id, { proxyId = null, detect = true, refreshGeo = false, persist = true } = {}) {
  const vm = getVm(root, id)
  if (!vm?.browser_environment || vm.browser_environment.schema !== 1)
    return { ok: false, applied: false, reason: 'not_browser_environment', timezone: null }
  const bound = proxyId || vm.proxy?.id
  if (!bound || vm.proxy?.id !== bound)
    return { ok: false, applied: false, reason: 'proxy_required', timezone: null }
  let geo = pool.proxyGeography?.(bound) || geoOf(pool.getProxyByIdWithAuth?.(bound))
  let env
  try { if (!refreshGeo) env = environmentFromProxyGeo(geo) } catch {}
  if (!env && detect && accountNetworkAllowed(root, id) && typeof pool.detectGeo === 'function') {
    const result = await pool.detectGeo(bound, { force: refreshGeo })
    if (result?.ok) { try { env = environmentFromProxyGeo(result.geo) } catch {} }
  }
  if (!env) return { ok: false, applied: false, reason: 'proxy_environment_unknown', timezone: null }
  const latest = getVm(root, id)
  if (!latest || proxyBindingHash(latest.proxy) !== proxyBindingHash(vm.proxy) || !accountNetworkAllowed(root, id))
    return { ok: false, applied: false, reason: 'proxy_binding_changed', timezone: null }
  const applied = ['timezone', 'locale', 'region'].some(key => vm[key] !== env[key])
  if (applied && latest.status === 'running')
    return { ok: false, applied: false, reason: 'browser_environment_requires_stop', timezone: env.timezone }
  if (persist) patchVmRecord(root, id, { ...env, timezone_source: 'proxy_geo', locale_source: 'proxy_geo',
    region_source: 'proxy_geo', fingerprint: { ...latest.fingerprint, timezone: env.timezone, locale: env.locale },
    proxy_environment: { schema: 1, ...env, proxy_id: bound, binding_hash: proxyBindingHash(vm.proxy), synced_at: new Date().toISOString() } })
  return { ok: true, applied, ...env, reason: applied ? null : 'already_current' }
}
