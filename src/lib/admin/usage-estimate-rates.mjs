import { OFFICIAL_PRICE_KEY } from './official-price-sync.mjs'
import { SettingsRepo } from '../db/repos/settings-repo.mjs'
import { BUILTIN_ALIASES, BUILTIN_RATES, BUILTIN_SOURCE } from './builtin-rates.mjs'

/** Read saved rates and shipped rates without a network request or a billing mutation. */
export function resolvePrice(rawModel) {
  const raw = String(rawModel || '').split('/').pop().replace(/\[[^\]]*\]$/, '').toLowerCase()
  const id = BUILTIN_ALIASES[raw] || raw
  let official = null
  let snapshot = null
  try { snapshot = new SettingsRepo().get('price_catalog_modelsdev', null) } catch { /* Standalone logs use shipped rates. */ }
  try { official = new SettingsRepo().get(OFFICIAL_PRICE_KEY, null) } catch {}
  const officialRate = official?.openai?.[raw]?.price || official?.openai?.[id]?.price
  const platform = BUILTIN_RATES.anthropic[id] || snapshot?.anthropic?.[id]?.price ? 'anthropic' : 'openai'
  const builtin = BUILTIN_RATES[platform]?.[id]
  const saved = snapshot?.[platform]?.[id]?.price
  const rate = officialRate || saved || builtin
  if (!rate || !['input', 'output', 'cache_read'].every((key) => Number.isFinite(rate[key]) && rate[key] >= 0))
    return null
  return {
    id, platform,
    price: { ...builtin, ...rate, modes: { ...builtin?.modes, ...rate.modes } },
    source: officialRate ? 'openai-public' : saved ? 'local-snapshot' : 'builtin',
    version: officialRate ? official.fetched_at : saved ? snapshot.fetched_at || null : BUILTIN_SOURCE,
  }
}
