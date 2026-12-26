import type { ApiEndpoint } from '@/types/panel-api-endpoints'
import { StatusMark } from '@/components/status-mark'
import type { StatusBarShow } from './status-bar-options'

export function ProviderType({ endpoint }: { endpoint: ApiEndpoint }) {
  return (
    <div className='min-w-0 space-y-1'>
      <div className='flex flex-wrap items-center gap-x-1.5 gap-y-1'>
        <span className='rounded border px-1.5 py-0.5 text-[10px] leading-none font-semibold text-muted-foreground'>
          API Key
        </span>
        <span className='inline-flex rounded border border-border/70 px-1.5 py-0.5 font-mono text-[11px] leading-none font-semibold text-muted-foreground tabular-nums'>
          优先级-{endpoint.priority ?? 0}
        </span>
      </div>
      <span className='block truncate font-mono text-[11px] text-muted-foreground'>
        {endpoint.wire_api === 'chat'
          ? 'Chat Completions'
          : endpoint.wire_api === 'responses'
            ? 'Responses'
            : '自动协议'}
      </span>
      <span className='block text-[11px] text-muted-foreground'>
        {endpoint.models?.length || 0} 个模型
      </span>
    </div>
  )
}
export function ProviderStatus({
  endpoint,
  show = { label: true, bar: true, proxy: true },
}: {
  endpoint: ApiEndpoint
  show?: StatusBarShow
}) {
  const keys = endpoint.api_key_entries || [],
    enabled = keys.filter((key) => !key.disabled).length
  const color = endpoint.disabled
    ? 'var(--status-none)'
    : enabled
      ? 'var(--status-ok)'
      : 'var(--status-caution)'
  return (
    <div className='min-w-0 space-y-1'>
      {show.label ? (
        <div className='flex items-center gap-1.5'>
          <StatusMark
            variant='pill'
            className='text-xs'
            tone={{
              key: endpoint.disabled ? 'off' : 'ok',
              cls: endpoint.disabled ? 'off' : 'ok',
              text: endpoint.disabled ? '已停用' : '已启用',
            }}
          />
        </div>
      ) : null}
      {show.bar ? (
        <div
          className='flex items-center gap-1.5'
          title='Key 配置启用状态；不代表实时连通性'
        >
          <div
            className='flex h-1.5 min-w-0 flex-1 gap-px overflow-hidden rounded-full track-recessed'
            aria-hidden
          >
            {Array.from({ length: 16 }, (_, i) => (
              <span
                key={i}
                className='h-full flex-1'
                style={{
                  backgroundColor:
                    i < Math.ceil((16 * enabled) / Math.max(1, keys.length))
                      ? color
                      : 'var(--status-none)',
                }}
              />
            ))}
          </div>
          <span className='max-w-[6rem] shrink-0 truncate text-xs font-medium text-muted-foreground'>
            {enabled}/{keys.length} Key
          </span>
        </div>
      ) : null}
      {show.proxy ? (
        <span className='block truncate text-[11px] text-muted-foreground'>
          {keys.some((key) => key.proxy_id || key.proxy_url)
            ? '已配置 Key 代理'
            : '未配置 Key 代理'}
        </span>
      ) : null}
    </div>
  )
}
