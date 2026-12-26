import path from 'node:path'

const pools = new Map()
/** Use the running panel's pool, including its provider configuration, auth and timeout policy. */
export function registerStartupProxyPool(root, pool) {
  if (
    typeof root !== 'string' ||
    typeof pool?.detectGeo !== 'function' ||
    typeof pool?.getProxyByIdWithAuth !== 'function' ||
    typeof pool?.probeById !== 'function'
  )
    throw new Error('Invalid startup proxy pool')
  const key = path.resolve(root)
  pools.set(key, pool)
  return () => {
    if (pools.get(key) === pool) pools.delete(key)
  }
}
function canonical(value) {
  if (!value) return ''
  const url = new URL(value)
  if (url.protocol === 'socks5:') url.protocol = 'socks5h:'
  return url.href
}
/** No standalone provider, direct route or cached success can replace the panel's probe. */
export async function probeStartupProxy(root, proxyId, expectedUrl, { kind = 'geo' } = {}) {
  const pool = pools.get(path.resolve(root))
  if (!pool) return { ok: false, error: 'proxy_pool_unavailable' }
  const row = pool.getProxyByIdWithAuth(proxyId)
  if (!row) return { ok: false, error: 'proxy_not_found' }
  if (canonical(row.url) !== canonical(expectedUrl)) return { ok: false, error: 'proxy_binding_changed' }
  if (!['geo', 'transport'].includes(kind)) return { ok: false, error: 'invalid_proxy_probe' }
  const result = await (kind === 'geo' ? pool.detectGeo(proxyId, { force: true }) : pool.probeById(proxyId))
  const latest = pool.getProxyByIdWithAuth(proxyId)
  if (!latest || canonical(latest.url) !== canonical(expectedUrl)) return { ok: false, error: 'proxy_binding_changed' }
  if (kind === 'geo') return result
  if (!result?.ok) return { ok: false, error: result?.error || 'proxy_probe_failed' }
  return result.probe?.ok === true ? { ok: true } : { ok: false, error: result.probe?.error || 'proxy_probe_failed' }
}
