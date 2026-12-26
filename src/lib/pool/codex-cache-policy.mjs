// Estimates affect ordering only. Admission still checks both official quota windows.
const replayCosts = new Map()

export function contextEstimate(body = {}) {
  if (!body || typeof body !== 'object') return 0
  // Count one item at a time to avoid allocating another full long-history payload.
  const input = body.input ?? body.messages
  const bytes = value => value == null ? 0 : Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value))
  const history = Array.isArray(input) ? input.reduce((sum, item) => sum + bytes(item), 0) : bytes(input)
  return Math.ceil((history + bytes(body.instructions) + bytes(body.tools)) / 4)
}

export function stickyDelay(tokens, cap = 45000) {
  const ms = tokens >= 500000 ? 45000 : tokens >= 300000 ? 30000 : tokens >= 100000 ? 15000 : tokens >= 32000 ? 5000 : 2000
  return Number.isFinite(cap) ? Math.max(0, Math.min(cap, ms)) : ms
}

export function replayClass(body, tokens) {
  return JSON.stringify([String(body?.model || '').slice(0,128), String(body?.reasoning?.effort || '').slice(0,24),
    stickyDelay(tokens), ['priority','fast'].includes(body?.service_tier) ? 'fast' : 'standard'])
}

export function observeReplay(key, before, after) {
  if (!key || !Number.isFinite(before) || !Number.isFinite(after) || after <= before || after > 100) return
  const sample = after - before
  const prior = replayCosts.get(key)
  replayCosts.delete(key)
  replayCosts.set(key, prior == null ? sample : .75 * prior + .25 * sample)
  if (replayCosts.size > 128) replayCosts.delete(replayCosts.keys().next().value)
}

// Bucket sustainable turns so nearly equivalent accounts keep the existing load/idle order.
// With no observations use broad bands, never treat a missing reading as a full window.
export function runway(vm, policy, tokens, key, now, credits) {
  const extra = vm.codex?.extra || vm.codex_extra || {}
  const room = (period) => {
    const used = extra['codex_' + period + '_used_percent'] ?? (vm['utilization_' + period] ?? NaN) * 100
    const reset = Date.parse(extra['codex_' + period + '_reset_at'] || vm['reset_' + period] || '')
    if (!Number.isFinite(used) || reset <= now) return null
    return Math.max(0, policy['limit_' + period] * 100 - used)
  }
  const noFive = vm.client_account?.has_5h_limit === false || extra.codex_has_5h_limit === false
  const five = noFive ? null : room('5h')
  const week = credits ? null : room('7d')
  if (five == null && week == null) return -1
  const cost = replayCosts.get(key) ?? 0
  const bucket = tokens >= 300000 ? 5 : tokens >= 100000 ? 10 : 20
  const remaining = Math.min(five == null ? Infinity : five - cost, week ?? Infinity)
  if (remaining < 0) return -2
  return Math.floor(remaining / Math.max(bucket, cost))
}
