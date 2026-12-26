/** Removed application features, including legacy aliases; checked before any route side effects. */
export function removedFeaturePath(pathname) {
  if (/^\/(?:v1\/)?messages(?:\/count_tokens)?$/.test(pathname) || /^\/api\/panel\/vms\/[^/]+\/oauth\/credential$/.test(pathname)) return false
  return (
    /^\/(?:v1\/)?messages(?:\/|$)/.test(pathname) ||
    /\/(?:anthropic|claude-reset|pricing|billing|redeem-codes|redeem|balance|official-cc-bootstrap|wrap-cli)(?:\/|$)/.test(
      pathname,
    ) ||
    /\/(?:seed-settings|seed-upload-log|update-claude-code|reconcile-fingerprint|reset-fingerprint)(?:\/|$)/.test(
      pathname,
    ) ||
    /\/model-policy\/sync-worker$/.test(pathname) ||
    /\/oauth\/(?:credential|setup-token|auth-login|convert|session-key)(?:\/|$)/.test(pathname)
  )
}

const commercial =
  /^(?:billing|pricing|currency|cost|costs|.*_cost|.*_costs|cost[A-Z].*|.*Cost(?:Usd)?|.*CostBreakdown|price_source|price_version|pricing_model|pricingModel|rate_multiplier|rateMultiplier|groupMultiplier|quota_usd|quota_usd_used|rate_limit_[15][hd]|rate_limit_7d|usage_5h|usage_1d|usage_7d)$/
const rawRecord = new Set(['inbound_body', 'outbound_body', 'body', 'client_body', 'raw', 'record'])
const usageValue = new Set(['total_cost', 'today_cost', 'window_5h_cost', 'window_7d_cost',
  'totalCost', 'todayCost', 'yesterdayCost',
  'input_cost', 'output_cost', 'cache_read_cost', 'cache_creation_cost', 'image_cost', 'web_search_cost'])

/** Management DTOs only. Provider output and raw diagnostic records retain their original content. */
export function managementPayload(value, { providerCredits = false } = {}) {
  if (Array.isArray(value)) return value.map((item) => managementPayload(item, { providerCredits }))
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if ((commercial.test(key) && !usageValue.has(key)) || (key === 'balance' && !providerCredits)) continue
    out[key] = rawRecord.has(key)
      ? item
      : managementPayload(item, {
          providerCredits: providerCredits || /credits|codex_usage/.test(key),
        })
  }
  return out
}
