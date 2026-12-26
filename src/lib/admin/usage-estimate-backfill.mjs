import { costColumnsFromUsage } from './usage-estimate.mjs'

/** Recover missing display estimates from stored usage; existing amounts and key quotas are preserved. */
export function backfillUsageEstimates(db) {
  const read = db.prepare(`SELECT * FROM usage_logs WHERE id > ? AND total_cost IS NULL
    AND pricing_model IS NULL AND (input_tokens+output_tokens+cache_read_tokens+cache_creation_tokens)>0
    ORDER BY id LIMIT 250`)
  const keys = ['input_cost', 'output_cost', 'cache_read_cost', 'cache_creation_cost', 'web_search_cost',
    'image_cost', 'total_cost', 'pricing_model', 'price_source', 'price_version', 'long_context']
  const update = db.prepare(`UPDATE usage_logs SET ${keys.map((key) => `${key}=?`).join(',')}
    WHERE id=? AND total_cost IS NULL AND pricing_model IS NULL`)
  let cursor = '', count = 0
  for (;;) {
    const rows = read.all(cursor)
    if (!rows.length) return count
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        let image = null
        if (row.image_usage) {
          try { image = { usage: JSON.parse(row.image_usage), model: row.image_model, only: row.protocol === 'openai.images' } }
          catch { image = { usage: null, model: row.image_model, only: row.protocol === 'openai.images' } }
        }
        const estimated = costColumnsFromUsage(row, row.upstream_model || row.model || row.requested_model, image)
        count += update.run(...keys.map((key) => estimated[key] ?? null), row.id).changes
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    cursor = rows.at(-1).id
  }
}
