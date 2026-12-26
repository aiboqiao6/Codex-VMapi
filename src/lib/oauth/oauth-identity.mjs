/**
 * Exchange-time OAuth account identity.
 * Flatten helper/token shapes, then fill gaps from claude_cli/bootstrap.
 * This is part of ticket exchange, not official Claude Code first-run.
 */
function firstText(...values) {
  for (const value of values) {
    const text = String(value || '').trim()
    if (text) return text
  }
  return null
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

const SUBSCRIPTION_TYPES = new Set(['pro', 'max', 'team', 'enterprise'])

export function normalizeSubscriptionType(value) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
  return SUBSCRIPTION_TYPES.has(key) ? key : null
}

function subscriptionTypeFromText(text) {
  const blob = String(text || '').toLowerCase()
  if (!blob) return null
  if (/\b(claude[_\s-]*max|max\s*20x)\b/.test(blob)) return 'max'
  if (/\bclaude[_\s-]*enterprise\b/.test(blob)) return 'enterprise'
  if (/\bclaude[_\s-]*team\b/.test(blob)) return 'team'
  if (/\bclaude[_\s-]*pro\b/.test(blob)) return 'pro'
  return null
}

function planFromProfile(profile) {
  const account = profile?.account || {}
  const org = profile?.organization || {}
  if (account.has_claude_max === true) return 'max'
  const orgType = String(org.organization_type || profile.organization_type || '').toLowerCase()
  const rateTier = String(org.rate_limit_tier || '').toLowerCase()
  if (orgType === 'claude_max' || rateTier.includes('max')) return 'max'
  if (account.has_claude_pro === true || orgType === 'claude_pro' || rateTier.includes('pro')) return 'pro'
  if (orgType === 'claude_enterprise') return 'enterprise'
  if (orgType === 'claude_team') return 'team'
  return null
}

/** Plan from the exchange/bootstrap body. Explicit field, profile, then text. */
export function subscriptionTypeFromOauthRaw(raw) {
  if (raw == null) return null
  if (typeof raw === 'string') return subscriptionTypeFromText(raw)
  if (typeof raw !== 'object') return null
  const explicit = normalizeSubscriptionType(
    raw.subscriptionType || raw.subscription_type || raw.claudeAiOauth?.subscriptionType,
  )
  if (explicit) return explicit
  const profiles = [raw, raw.profile, raw.oauth_profile].filter((item) => item && typeof item === 'object')
  for (const profile of profiles) {
    const tier = planFromProfile(profile)
    if (tier) return tier
  }
  return subscriptionTypeFromText(JSON.stringify(raw))
}

export function flattenOauthIdentity(raw = {}) {
  const account = asObject(raw.account)
  const organization = asObject(raw.organization)
  const oauthAccount = asObject(raw.oauth_account)
  const profile = asObject(raw.profile)
  return {
    email: firstText(
      raw.email,
      raw.email_address,
      raw.emailAddress,
      account.email_address,
      account.email,
      oauthAccount.account_email,
      oauthAccount.email,
      profile.email,
    ),
    account_uuid: firstText(
      raw.account_uuid,
      raw.accountUuid,
      account.uuid,
      account.account_uuid,
      oauthAccount.account_uuid,
      profile.account_uuid,
    ),
    org_uuid: firstText(
      raw.org_uuid,
      raw.orgUuid,
      raw.organization_uuid,
      organization.uuid,
      organization.org_uuid,
      organization.organization_uuid,
      oauthAccount.organization_uuid,
      profile.organization_uuid,
    ),
    subscription_type: subscriptionTypeFromOauthRaw(raw),
  }
}

export function oauthIdentityComplete(identity = {}) {
  return !!(identity.email && identity.account_uuid && identity.org_uuid)
}

export function applyOauthIdentity(cred = {}, identity = {}) {
  const next = { ...cred }
  if (identity.email) {
    next.email = identity.email
    next.email_address = identity.email
  }
  if (identity.account_uuid) next.account_uuid = identity.account_uuid
  if (identity.org_uuid) next.org_uuid = identity.org_uuid
  if (identity.subscription_type) next.subscription_type = identity.subscription_type
  return next
}

