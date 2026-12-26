import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type {
  ApiEndpoint,
  ProviderUsageResult,
} from '@/types/panel-api-endpoints'
import { RefreshCw } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { AccountMiniColumn } from './account-mini-column'
import { UsageMeter } from './usage-meter'
import { AccountMetricRow } from './usage-windows'

/** Manual, shared query cache: switching list/card does not issue another request. */
export function ProviderUsage({
  endpoint,
  onConfigure,
  compact = false,
}: {
  endpoint: ApiEndpoint
  onConfigure: () => void
  compact?: boolean
}) {
  const keys = (endpoint.api_key_entries || []).filter((key) => !key.disabled)
  const [selectedKey, setSelectedKey] = useState('')
  const keyId = keys.some((key) => key.id === selectedKey)
    ? selectedKey
    : keys[0]?.id || ''
  const usage = useQuery({
    queryKey: [
      'panel',
      'provider-usage',
      endpoint.id,
      endpoint.updated_at,
      endpoint.usage_query,
      keyId,
    ],
    enabled: false,
    retry: false,
    queryFn: async ({ signal }) =>
      (
        await api<{ result: ProviderUsageResult }>(
          '/api/panel/api-endpoints/' +
            encodeURIComponent(endpoint.id) +
            '/usage',
          {
            method: 'POST',
            signal,
            body: JSON.stringify({ key_id: keyId || undefined }),
          }
        )
      ).result,
  })
  const result = usage.isError ? undefined : usage.data
  const configured = endpoint.usage_query?.enabled
  const format = (value: number) =>
    value.toLocaleString(undefined, { maximumFractionDigits: 6 })
  const queried = result
    ? '查询于 ' + new Date(result.queried_at).toLocaleString()
    : ''
  const remaining =
    result?.remaining != null
      ? '剩余 ' + format(result.remaining) + ' ' + result.unit
      : result?.plan_name || (configured ? '尚未查询' : '未配置')
  const detail = result
    ? [
        result.used != null ? '已用 ' + format(result.used) : '',
        result.total != null ? '总额 ' + format(result.total) : '',
        result.unit,
      ]
        .filter(Boolean)
        .join(' / ')
    : ''
  const pct =
    result?.used != null && result.total != null && result.total > 0
      ? Math.min(100, (100 * result.used) / result.total)
      : null
  const actions = (
    <div
      className='-ms-1.5 flex h-5 min-w-0 items-center gap-1.5'
      data-provider-quota-actions
    >
      {keys.length > 1 ? (
        <select
          aria-label={(endpoint.name || endpoint.id) + ' 额度查询 Key'}
          className='h-5 max-w-24 min-w-0 rounded border bg-background px-1 text-[10.5px]'
          value={keyId}
          onChange={(e) => setSelectedKey(e.target.value)}
        >
          {keys.map((key) => (
            <option key={key.id} value={key.id}>
              Key …{key.key_suffix || key.api_key.slice(-4)}
            </option>
          ))}
        </select>
      ) : null}
      <Button
        size='sm'
        variant='ghost'
        className='h-5 shrink-0 gap-1 px-1.5 text-[11px]'
        disabled={usage.isFetching}
        onClick={() => (configured ? void usage.refetch() : onConfigure())}
      >
        <RefreshCw
          className={'size-3' + (usage.isFetching ? ' animate-spin' : '')}
        />
        {configured ? (usage.isFetching ? '查询中' : '查询额度') : '配置额度'}
      </Button>
    </div>
  )
  if (compact)
    return (
      <div className='grid min-w-0 gap-1' aria-label='供应商额度'>
        <div className='flex min-w-0 items-end gap-1.5'>
          <AccountMiniColumn
            now={Date.now()}
            w={{ key: 'quota', label: '额度', pct, note: null, reset: null }}
          />
          <AccountMiniColumn
            neutral
            now={Date.now()}
            w={{
              key: 'keys',
              label: 'Key',
              pct: endpoint.api_key_entries?.length
                ? (100 * keys.length) / endpoint.api_key_entries.length
                : null,
              note: keys.length ? '已启用 Key' : '未配置 Key',
              reset: null,
            }}
          />
          <span
            className='ms-auto min-w-0 truncate text-right font-mono text-[11px] tabular-nums'
            title={remaining + ' · ' + detail + ' · ' + queried}
          >
            {usage.isError ? '额度不可用' : remaining}
          </span>
        </div>
        {usage.isError ? (
          <span
            role='alert'
            className='truncate text-xs text-destructive'
            title={usage.error.message}
          >
            额度不可用 · {usage.error.message}
          </span>
        ) : null}
        {actions}
      </div>
    )
  return (
    <div className='grid min-w-0 gap-1' aria-label='供应商额度'>
      <AccountMetricRow
        label='用量'
        meter={
          pct == null ? (
            <span className='block h-[5px] w-full rounded-full track-recessed' />
          ) : (
            <UsageMeter value={pct} size='sm' ticks={false} />
          )
        }
        value={pct == null ? '—' : pct.toFixed(0) + '%'}
        detail={result?.unit || ''}
        title={detail}
      />
      <AccountMetricRow
        label='余额'
        meter={
          usage.isError ? (
            <span
              role='alert'
              className='block truncate text-xs text-destructive'
              title={usage.error.message}
            >
              额度不可用 · {usage.error.message}
            </span>
          ) : (
            <span className='block truncate font-mono text-xs font-medium tabular-nums'>
              {remaining}
            </span>
          )
        }
        value=''
        detail={result ? new Date(result.queried_at).toLocaleTimeString() : ''}
        title={remaining + ' · ' + detail + ' · ' + queried}
      />
      {actions}
    </div>
  )
}
