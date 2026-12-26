export function savedEndpointKey(store, keyId) {
  const id = String(keyId || '').trim()
  if (!id || !store?.listRaw) return null
  for (const endpoint of store.listRaw()) {
    const key = (endpoint.api_key_entries || []).find((item) => item.id === id)
    if (!key) continue
    return {
      api_key: key.api_key,
      proxy_id: key.proxy_id || '',
      proxy_url: key.proxy_url || '',
      base_url: endpoint.base_url || '',
      auth_scheme: endpoint.auth_scheme || endpoint.headers?.auth_scheme || '',
    }
  }
  return null
}
export function resolveConsoleProxyUrl(proxyPool, proxyId) {
  const id = String(proxyId || '').trim()
  if (!id) return ''
  const proxy = proxyPool?.getProxyByIdWithAuth?.(id)
  if (!proxy?.url) {
    throw Object.assign(new Error('所选代理不存在或没有可转发地址'), { code: 'proxy_not_found', status: 400 })
  }
  const url = new URL(proxy.url)
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname)
    throw new Error('Invalid proxy address')
  return proxy.url
}
