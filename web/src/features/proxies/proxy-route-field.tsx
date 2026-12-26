import { useId } from 'react'
import type { VmProxySnap } from '@/types/panel-vm'
import { proxyHealthKey, proxyIsLocal, proxyNodeName } from './proxy-sort'

export type RouteMode = NonNullable<VmProxySnap['route_mode']>

export function relayOptions(
  proxies: VmProxySnap[],
  exit?: VmProxySnap | null
) {
  const byId = new Map(proxies.map((p) => [p.id, p]))
  return proxies.filter((p) => {
    const seen = new Set([exit?.id])
    let hop: VmProxySnap | undefined = p
    while (hop?.id) {
      if (
        seen.has(hop.id) ||
        proxyIsLocal(hop) ||
        !['ok', 'unknown'].includes(proxyHealthKey(hop)) ||
        (exit && (hop.owner_user_id ?? null) !== (exit.owner_user_id ?? null))
      )
        return false
      seen.add(hop.id)
      if (hop.route_mode !== 'pool_proxy') return true
      hop = byId.get(hop.relay_proxy_id)
    }
    return false
  })
}

export function ProxyRouteField({
  mode,
  onMode,
  relayId,
  onRelay,
  relays,
}: {
  mode: RouteMode
  onMode: (mode: RouteMode) => void
  relayId: string
  onRelay: (id: string) => void
  relays?: VmProxySnap[]
}) {
  const group = useId()
  const choices = [
    ['direct', '直连'],
    ['local_proxy', '本机代理中转'],
    ['pool_proxy', '代理池节点中转'],
  ] as const
  return (
    <fieldset className='space-y-2 rounded-md border bg-muted/20 p-3'>
      <legend className='px-1 text-sm font-medium'>节点连接方式</legend>
      <div className='flex flex-wrap gap-3 text-sm'>
        {choices.map(([value, label]) =>
          value === 'pool_proxy' && !relays ? null : (
            <label key={value} className='inline-flex items-center gap-1.5'>
              <input
                type='radio'
                name={group}
                checked={mode === value}
                onChange={() => onMode(value)}
              />
              {label}
            </label>
          )
        )}
      </div>
      {mode === 'pool_proxy' ? (
        <>
          <select
            className='h-9 w-full rounded-md border bg-background px-2 text-sm'
            aria-label='中转节点'
            value={relayId}
            onChange={(e) => onRelay(e.target.value)}
          >
            <option value=''>
              {relays?.length ? '选择中转节点' : '暂无可用中转节点'}
            </option>
            {relayId && !relays?.some((p) => p.id === relayId) && (
              <option disabled value={relayId}>
                原节点不可用，请重新选择
              </option>
            )}
            {relays?.map((p) => (
              <option key={p.id} value={p.id}>
                {proxyNodeName(p)} ·{' '}
                {p.source_protocol?.toUpperCase() || 'SOCKS5'} · {p.id}
              </option>
            ))}
          </select>
          <p className='text-xs text-muted-foreground'>
            先连接中转节点，再连接出口代理。中转不可用时停止连接。
          </p>
        </>
      ) : (
        <p className='text-xs text-muted-foreground'>
          {mode === 'local_proxy'
            ? '通过宿主机的本机代理连接出口节点。'
            : '直接连接出口节点，绕过本机代理。'}
        </p>
      )}
    </fieldset>
  )
}
