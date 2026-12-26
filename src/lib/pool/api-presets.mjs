export const OPENAI_OFFICIAL_URL = 'https://api.openai.com'

export const API_ENDPOINT_PRESETS = [
  { kind: 'openai', label: 'OpenAI 官方', base_url: OPENAI_OFFICIAL_URL, protocol: 'openai' },
  { kind: 'custom', label: '自定义', base_url: '', protocol: 'openai' },
]

export function trimBaseUrl(url) {
  return String(url || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1$/i, '')
}

export function normalizeKind(kind, baseUrl = '') {
  const k = String(kind || '')
    .trim()
    .toLowerCase()
  if (k === 'claude' || k === 'anthropic') throw Object.assign(new Error('Only OpenAI endpoints are supported'), {code:'unsupported_platform', status:400})
  if (k === 'openai') return 'openai'
  const u = trimBaseUrl(baseUrl)
  if (u === OPENAI_OFFICIAL_URL) return 'openai'
  return 'custom'
}

export function normalizeProtocol(protocol) {
  if (protocol && protocol !== 'openai') throw Object.assign(new Error('Only OpenAI protocol is available'), {code:'unsupported_platform',status:400})
  return 'openai'
}

export function resolvePreset(kind, input = {}) {
  const resolvedKind = normalizeKind(kind || input.kind, input.base_url)
  const preset = API_ENDPOINT_PRESETS.find((p) => p.kind === resolvedKind) || API_ENDPOINT_PRESETS[1]
  const protocol = normalizeProtocol(input.protocol, resolvedKind)
  const base_url = resolvedKind === 'custom' ? trimBaseUrl(input.base_url) : preset.base_url
  return {
    kind: resolvedKind,
    protocol,
    base_url,
    name: String(input.name || '').trim() || (resolvedKind === 'custom' ? 'api' : preset.label),
  }
}

export function modelsUrl(baseUrl, { afterId } = {}) {
  const base = trimBaseUrl(baseUrl)
  const url = `${base}/v1/models`
  if (afterId) return `${url}?after_id=${encodeURIComponent(afterId)}`
  return url
}

export function messagesUrl(baseUrl) {
  throw Object.assign(new Error('Messages endpoints have been removed'), {code:'unsupported_platform',status:400})
}

export function chatCompletionsUrl(baseUrl) {
  return `${trimBaseUrl(baseUrl)}/v1/chat/completions`
}

export function responsesUrl(baseUrl) {
  return `${trimBaseUrl(baseUrl)}/v1/responses`
}

export function upstreamAuthHeaders(protocol, apiKey, extra = {}) {
  normalizeProtocol(protocol)
  const headers = { ...Object.fromEntries(Object.entries(extra).filter(([name]) =>
    !['__wire_api', 'authorization', 'cookie', 'x-api-key', 'auth_scheme', 'authscheme', 'anthropic_apikey_auth_scheme'].includes(name.toLowerCase()))),
    authorization: `Bearer ${String(apiKey || '').trim()}` }
  delete headers.auth_scheme
  delete headers.authScheme
  delete headers['x-api-key']
  delete headers['anthropic-version']
  delete headers['anthropic-beta']
  return headers
}

const SKIP_OPENAI =
  /^(whisper|tts-|dall-e|chatgpt-image|gpt-image|text-embedding|text-moderation|omni-moderation|davinci|babbage|curie)/i

export function parseUpstreamModels(payload, protocol = 'openai') {
  normalizeProtocol(protocol)
  const rows = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    const name = String(row?.id || row?.name || '').trim()
    if (!name) continue
    if (protocol === 'openai' && SKIP_OPENAI.test(name)) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      name,
      alias: name,
      display_name: String(row?.display_name || row?.id || name),
    })
  }
  return out
}

export function mergeModelLists(existing = [], fetched = []) {
  const have = new Map()
  const out = []
  for (const m of existing) {
    const name = String(m.name || m.upstream_name || '').trim()
    if (!name) continue
    const rec = {
      id: m.id,
      name,
      alias: String(m.alias || name).trim() || name,
      image: !!m.image,
      thinking: m.thinking,
    }
    have.set(name.toLowerCase(), rec)
    out.push(rec)
  }
  for (const m of fetched) {
    const name = String(m.name || m.id || '').trim()
    if (!name || have.has(name.toLowerCase())) continue
    const rec = {
      name,
      alias: String(m.alias || name).trim() || name,
      image: !!m.image,
    }
    have.set(name.toLowerCase(), rec)
    out.push(rec)
  }
  return out
}
