import type { OpsModelRow } from '@/types/panel-overview'

/** Only actual requested models; no fixed families inherited from the removed backend. */
export function trafficModelRows(rows: OpsModelRow[]) {
  const bag = new Map<
    string,
    {
      model: string
      requests: number
      errors: number
      ttftSum: number
      ttftN: number
      durSum: number
      durN: number
    }
  >()
  for (const row of rows) {
    const model = String(row.model || '未知模型')
    const item = bag.get(model) || {
      model,
      requests: 0,
      errors: 0,
      ttftSum: 0,
      ttftN: 0,
      durSum: 0,
      durN: 0,
    }
    const count = Number(row.requests) || 0
    item.requests += count
    item.errors += Number(row.errors) || 0
    if (row.avg_first_token_ms != null) {
      const samples = row.ttft_samples ?? count
      item.ttftSum += row.avg_first_token_ms * samples
      item.ttftN += samples
    }
    if (row.avg_duration_ms != null) {
      item.durSum += row.avg_duration_ms * count
      item.durN += count
    }
    bag.set(model, item)
  }
  return [...bag.values()]
    .sort((a, b) => b.requests - a.requests)
    .map((row) => ({
      model: row.model,
      requests: row.requests,
      errors: row.errors,
      avg_first_token_ms: row.ttftN
        ? Math.round(row.ttftSum / row.ttftN)
        : null,
      avg_duration_ms: row.durN ? Math.round(row.durSum / row.durN) : null,
    }))
}
