/** Process-local response IDs can continue only on their original account and API-key scope. */
const routes = new Map()
const MAX_ROUTES = 4096
const TTL_MS = 30 * 60000
const scope = (req) => (req?.apiKeyKind === 'managed' ? `key:${req.apiKeyRecord?.id}` : 'master')
const key = (root, req, id) => JSON.stringify([root, scope(req), id])

export function rememberCodexResponse(root, req, id, route, now = Date.now()) {
  if (typeof id !== 'string' || !id || id.length > 256 || !route?.vmId) return
  for (const [entry, value] of routes) if (value.expires <= now) routes.delete(entry)
  const entry = key(root, req, id)
  routes.delete(entry)
  const ttl = [7200000, 14400000].includes(route.retentionMs) ? route.retentionMs : TTL_MS
  routes.set(entry, { ...route, expires: now + ttl })
  while (routes.size > MAX_ROUTES) routes.delete(routes.keys().next().value)
}

export function resolveCodexResponse(root, req, id, now = Date.now()) {
  if (typeof id !== 'string' || !id) return null
  const entry = key(root, req, id),
    route = routes.get(entry)
  if (!route) return null
  if (route.expires <= now) {
    routes.delete(entry)
    return null
  }
  return {
    vmId: route.vmId,
    accountId: route.vmId,
    sessionId: route.sessionId,
    ...(route.model ? {model: route.model, tier: route.tier} : {}),
    ...(route.batch?.length ? { batch: route.batch } : {}),
    ...(route.backend ? { backend: route.backend } : {}),
  }
}

// Only turn metadata is retained. Scope includes the project, caller, conversation
// and call ID, so even identical tool names or IDs cannot cross conversations.
const toolTurns = new Map()
const borrowedThreads = new Map()
function remember(map, id, value, now) {
  map.delete(id)
  map.set(id, { value, expires: now + TTL_MS })
  while (map.size > MAX_ROUTES) map.delete(map.keys().next().value)
}
function lookup(map, id, now) {
  const item = map.get(id)
  if (!item) return null
  if (item.expires > now) return item.value
  map.delete(id)
  return null
}

export function rememberToolTurn(root, req, sessionKey, output, route, now = Date.now()) {
  if (!Array.isArray(output)) return route
  const calls = output.filter(item => ['function_call', 'custom_tool_call'].includes(item?.type))
  const turn = calls.length ? { ...route, batch: calls.map(item => item.call_id) } : route
  if (!sessionKey) return turn
  for (const call of calls) {
    if (typeof call.call_id !== 'string' || !call.call_id || call.call_id.length > 512) continue
    remember(toolTurns, key(root, req, [sessionKey, call.call_id]), calls.length > 1 ? turn : route, now)
  }
  return turn
}

export function resolveToolTurn(root, req, sessionKey, body, response, now = Date.now()) {
  if (!Array.isArray(body?.input)) return null
  // Earlier outputs in a full-history user request must not pin the next user turn.
  for (let i = body.input.length - 1; i >= 0; i--) {
    const item = body.input[i]
    if (['developer', 'system'].includes(item?.role)) continue
    if (!['function_call_output', 'custom_tool_call_output'].includes(item?.type)) return null
    if (response) return response.model ? response : null
    return sessionKey && typeof item.call_id === 'string'
      ? lookup(toolTurns, key(root, req, [sessionKey, item.call_id]), now) : null
  }
  return null
}

// Repeated temporary overflow can resume its own thread. Never share one
// with another seat or a newly bound generation of the primary conversation.
export function borrowedThread(root, req, sessionKey, home, vmId, model, save = null, now = Date.now()) {
  if (!sessionKey || !home?.sessionId || !vmId || vmId === home.vmId) return null
  const id = key(root, req, [sessionKey, home.vmId, home.sessionId, home.generation, vmId, model])
  if (save) remember(borrowedThreads, id, save, now)
  return lookup(borrowedThreads, id, now)
}

/** Only client-provided, self-contained history can start a new official thread.
 * For a response reference, require its own known batch to be supplied in full. */
export function canReplayToolHistory(body, route) {
  if (!Array.isArray(body?.input) || (body.previous_response_id && !route?.batch?.length)) return false
  const calls = new Map()
  let user = false
  for (const item of body.input) {
    if (!item || typeof item !== 'object' || item.type === 'item_reference') return false
    if ((!item.type || item.type === 'message') && item.role === 'user' && item.content?.length) user = true
    const id = item.call_id
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (typeof id !== 'string' || !id || calls.has(id)) return false
      calls.set(id, item.type + '_output')
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      if (calls.get(id) !== item.type || item.output == null) return false
      calls.set(id, null)
    }
  }
  return user && calls.size > 0 && [...calls.values()].every(value => value === null) &&
    (!route?.batch || route.batch.every(id => calls.get(id) === null))
}
