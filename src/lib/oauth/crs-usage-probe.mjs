/** Read old account snapshots without probing any provider. */
export function usageErrorText(probe = {}) {
  const raw = probe.usage_error || probe.error || probe.message || ''
  const candidates = raw && typeof raw === 'object' ? [raw.message, raw.type, raw.code] : [raw]
  return candidates.find((value) => typeof value === 'string' && value.trim()) || ''
}

export function isOfficialUsageRateLimited(probe = {}) {
  if (!probe || typeof probe !== 'object') return false
  if (probe.rate_limited === true) return true
  const status = Number(probe.usage_status || probe.status || 0)
  if (status === 429) return true
  return /rate limited|please try again later|too many requests/i.test(usageErrorText(probe))
}

/** Remaining backoff after official /usage 429. 0 = may hop. */
export function usageProbeBackoffRemainingMs(unified = {}, now = Date.now()) {
  const until = Date.parse(unified?.usage_rate_limited_until || '')
  if (Number.isFinite(until) && until > now) return until - now
  return 0
}
