/** Local parsing of official Codex model data; network operations belong to Codex. */
import { isSyncableGptCatalogId } from './gpt-ids.mjs'
export { SKIP_GPT, GPT_ID_PREFIX, isGptSeriesId, isSyncableGptCatalogId } from './gpt-ids.mjs'
export const CODEX_APP_VERSION = '0.160.0'
export const CODEX_USER_AGENT = 'codex_cli_rs/0.160.0'
export const CODEX_SEARCH_URL = 'https://chatgpt.com/backend-api/codex/alpha/search'
export const CODEX_IMAGE_GENERATIONS_URL = 'https://chatgpt.com/backend-api/codex/images/generations'
export const CODEX_IMAGE_EDITS_URL = 'https://chatgpt.com/backend-api/codex/images/edits'

function isCodexRequestSlug(id) { return isSyncableGptCatalogId(id) }

const CATALOG_VISIBILITY = new Set(['list', 'hide', 'none'])

function boundedText(value, maxBytes) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text && Buffer.byteLength(text) <= maxBytes ? text : undefined
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * Whitelisted upstream facts for one catalog row (codex-proxy-rs `transport/catalog.rs`).
 * A malformed field is dropped on its own; nothing is inferred from the model name.
 */
export function sanitizeCodexCatalogMetadata(row = {}) {
  const out = {}
  const put = (key, value) => {
    if (value !== undefined) out[key] = value
  }
  put('description', boundedText(row.description, 4 * 1024))
  put('priority', Number.isSafeInteger(row.priority) ? row.priority : undefined)
  put('visibility', CATALOG_VISIBILITY.has(row.visibility) ? row.visibility : undefined)
  const context = positiveInt(row.context_window)
  const maxContext = positiveInt(row.max_context_window)
  if (!(context && maxContext && context > maxContext)) {
    put('context_window', context)
    put('max_context_window', maxContext)
  }
  put('default_reasoning_level', boundedText(row.default_reasoning_level, 64))
  if (Array.isArray(row.supported_reasoning_levels)) {
    const efforts = []
    for (const level of row.supported_reasoning_levels) {
      const effort = boundedText(level?.effort, 64)
      if (effort && !efforts.includes(effort)) efforts.push(effort)
    }
    out.supported_reasoning_levels = efforts
  }
  if (Array.isArray(row.service_tiers)) {
    const tiers = []
    for (const tier of row.service_tiers) {
      const id = boundedText(tier?.id, 64)
      const name = boundedText(tier?.name, 256)
      if (!id || !name) continue
      const description = boundedText(tier?.description, 4 * 1024)
      tiers.push(description ? { id, name, description } : { id, name })
    }
    out.service_tiers = tiers
  }
  if (Array.isArray(row.input_modalities)) {
    out.input_modalities = row.input_modalities.filter((m) => typeof m === 'string' && /^[a-z_]+$/.test(m))
  }
  for (const key of ['supports_search_tool', 'supports_parallel_tool_calls', 'supported_in_api']) {
    put(key, typeof row[key] === 'boolean' ? row[key] : undefined)
  }
  return out
}

/**
 * Official Codex catalog: `{ models: [{ slug, display_name, ... }] }`.
 * Does not walk ChatGPT web `/backend-api/models` consumer trees.
 */
export function parseCodexModelCatalog(payload) {
  const rows = Array.isArray(payload?.models) ? payload.models : []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const id = String(row.slug || row.id || '').trim()
    if (!id || !isCodexRequestSlug(id) || seen.has(id.toLowerCase())) continue
    seen.add(id.toLowerCase())
    out.push({
      id,
      display_name: String(row.display_name || row.title || id).trim() || id,
      catalog: sanitizeCodexCatalogMetadata(row),
    })
  }
  return out
}

/** Extract gpt catalog ids from a Codex models payload. */
export function parseChatgptModelIds(payload) {
  return parseCodexModelCatalog(payload).map((row) => row.id)
}
