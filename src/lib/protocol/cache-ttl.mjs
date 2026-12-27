export const DEFAULT_CACHE_TTL = '1h'
export const CACHE_TTL_HEADER = 'x-kin-cache-ttl'

export function normalizeCacheTtl(value) {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!raw) return DEFAULT_CACHE_TTL
  if (
    raw === '1h' ||
    raw === '1hr' ||
    raw === '60m' ||
    raw === '3600' ||
    raw === 'hour' ||
    raw === '1hour' ||
    raw === 'default'
  )
    return '1h'
  if (raw === '5m' || raw === '5min' || raw === '300') return '5m'
  return DEFAULT_CACHE_TTL
}

export function cacheTtlFromRouting(routing = {}) {
  return normalizeCacheTtl(routing?.compatibility?.cache_ttl)
}

/** Bounded marker inventory for diagnostics. No prompt or image bytes. */
export function listCacheMarkers(body) {
  const hits = []
  const ttlOf = (control) => {
    if (!control || typeof control !== 'object') return null
    return control.ttl ? normalizeCacheTtl(control.ttl) : null
  }
  if (body?.cache_control) hits.push({ section: 'body', index: 0, ttl: ttlOf(body.cache_control), type: 'body' })
  if (Array.isArray(body?.system)) {
    for (const [index, block] of body.system.entries()) {
      if (block?.cache_control) {
        hits.push({ section: 'system', index, ttl: ttlOf(block.cache_control), type: block.type || 'text' })
      }
    }
  }
  if (Array.isArray(body?.tools)) {
    for (const [index, tool] of body.tools.entries()) {
      if (tool?.cache_control) {
        hits.push({ section: 'tools', index, ttl: ttlOf(tool.cache_control), type: tool.type || 'function' })
      }
    }
  }
  if (Array.isArray(body?.messages)) {
    for (const [index, message] of body.messages.entries()) {
      if (!Array.isArray(message?.content)) continue
      for (const [blockIndex, block] of message.content.entries()) {
        if (!block?.cache_control) continue
        hits.push({
          section: 'messages',
          index,
          blockIndex,
          role: message.role || null,
          ttl: ttlOf(block.cache_control),
          type: block.type || 'text',
        })
      }
    }
  }
  return hits
}
