import { SettingsRepo } from '../db/repos/settings-repo.mjs'

export const OFFICIAL_PRICE_KEY = 'openai_public_standard_prices'
const URL = 'https://developers.openai.com/api/docs/pricing.md'
const dollars = (text) => /^\$\d+(?:\.\d+)?$/.test(text || '') ? Number(text.slice(1)) : null

/** Read standard short-context text rates, using the published column labels. */
export function parseOfficialStandardPrices(markdown) {
  const prices = {}
  let standard = false
  let columns = []
  for (const line of markdown.split('\n')) {
    if (/^### Grouped Pricing Table data\s*$/.test(line)) {
      columns = []
    } else if (line.startsWith('#') || /^(Standard|Fast|Flex|Batch|Ultrafast)$/.test(line.trim())) {
      standard = /^### Standard pricing data\s*$|^Standard$/.test(line.trim())
      columns = []
    }
    if (!standard || !line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.includes('Model')) {
      columns = ['Model', 'input', 'output', 'cached input'].map((key) =>
        cells.findIndex((cell) => cell.toLowerCase().replace(/^short context /, '') === key.toLowerCase()))
      continue
    }
    if (columns.length !== 4 || columns.slice(0, 3).some((index) => index < 0)) continue
    const raw = cells[columns[0]]
    if (/\(long context\)$/.test(raw || '')) continue
    const id = raw?.replace(/\s+\(.+\)$/, '')
    const [input, output, cache] = columns.slice(1).map((index) => dollars(cells[index]))
    if (/^(gpt-|chat-|o[134])\S+$/.test(id || '') && input != null && output != null && !prices[id])
      prices[id] = { price: { input, output, cache_read: cache ?? input } }
  }
  if (!Object.keys(prices).length) throw new Error('Official standard pricing table missing')
  return prices
}

export async function syncOfficialPrices({ fetchImpl = fetch, repo = new SettingsRepo() } = {}) {
  const last = repo.get(OFFICIAL_PRICE_KEY, null)
  const fetchPrices = () => fetchImpl(URL, {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'text/markdown', ...(last?.etag ? { 'if-none-match': last.etag } : {}) },
  })
  const response = await fetchPrices().catch((error) => {
    if (error?.name !== 'TimeoutError' && !(error instanceof TypeError && error.cause)) throw error
    return fetchPrices()
  })
  if (response.status === 304) return
  if (!response.ok) throw new Error('Official pricing HTTP ' + response.status)
  const openai = parseOfficialStandardPrices(await response.text())
  repo.set(OFFICIAL_PRICE_KEY, { openai, fetched_at: new Date().toISOString(), etag: response.headers.get('etag') })
}
