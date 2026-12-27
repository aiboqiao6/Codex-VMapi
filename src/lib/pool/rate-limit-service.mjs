/** Hard scheduling block from runtime columns (sub2api Account.IsSchedulable). */
export function hardBlockOf(state = null, now = Date.now()) {
  if (!state) return null
  const rateLimit = Number(state.rate_limit_reset_at) || 0
  if (rateLimit > now) return { reason: 'rate_limited', until: rateLimit }
  const overload = Number(state.overload_until) || 0
  if (overload > now) return { reason: 'overloaded', until: overload }
  return null
}
