import type { ApiEndpoint } from '@/types/panel-api-endpoints'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { VmWeekOutcome } from '@/lib/vm-usage'

/** Aggregate gateway-recorded usage by the supplier's key IDs; wallet balances are separate. */
export function providerMetrics(
  endpoint: ApiEndpoint,
  accounts?: UsageAccountRow[]
) {
  const ids = new Set((endpoint.api_key_entries || []).map((key) => key.id))
  const rows = [
    ...new Map(
      (accounts || [])
        .filter((row) => row.account_id && ids.has(row.account_id))
        .map((row) => [row.account_id, row])
    ).values(),
  ]
  const sum = (read: (row: UsageAccountRow) => unknown): number | null => {
    const values = rows
      .map(read)
      .filter(
        (value) => value != null && value !== '' && typeof value !== 'boolean'
      )
      .map(Number)
      .filter((value) => Number.isFinite(value) && value >= 0)
    return values.length ? values.reduce((a, b) => a + b, 0) : null
  }
  const today = sum((row) => row.today?.requests ?? row.today_requests)
  const requests = sum((row) => row.window_7d_requests)
  const success = sum((row) => row.window_7d_success)
  const fail = sum((row) => row.window_7d_errors)
  const known =
    rows.length > 0 &&
    rows.every(
      (row) =>
        [row.window_7d_success, row.window_7d_errors].every(
          (value) =>
            typeof value === 'number' && Number.isInteger(value) && value >= 0
        ) &&
        (row.window_7d_success || 0) + (row.window_7d_errors || 0) ===
          row.window_7d_requests
    )
  const week: VmWeekOutcome | null = rows.length
    ? {
        known,
        success: success || 0,
        fail: fail || 0,
        req: requests ?? (success || 0) + (fail || 0),
        tok: sum((row) => row.window_7d_tokens) || 0,
        cost: sum((row) => row.window_7d_cost) || 0,
      }
    : null
  const ledger = [
    {
      key: '5h',
      label: '5H',
      cost: sum((row) => row.window_5h_cost),
      tokens: sum((row) => row.window_5h_tokens),
    },
    {
      key: '7d',
      label: '7D',
      cost: sum((row) => row.window_7d_cost),
      tokens: sum((row) => row.window_7d_tokens),
    },
    {
      key: 'total',
      label: '总计',
      cost: sum((row) => row.total_cost),
      tokens: sum((row) => row.total_tokens),
    },
  ]
  return { today, week, ledger }
}
