import { expect, it } from 'vitest'
import { relayOptions } from './proxy-route-field'
import { proxyRouteText } from './proxy-sort'

it('offers eligible relays and filters indirect loops, unhealthy nodes and other owners', () => {
  const exit = { id: 'exit', owner_user_id: 'one' }
  const relay = { ...exit, id: 'relay', label: '中转 A' }
  const via = {
    ...exit,
    id: 'via',
    route_mode: 'pool_proxy' as const,
    relay_proxy_id: 'relay',
  }
  const all = [
    exit,
    relay,
    via,
    { ...exit, id: 'px-local' },
    { ...exit, id: 'disabled', enabled: false },
    { ...exit, id: 'dead', status: 'fail' },
    { ...exit, id: 'foreign', owner_user_id: null },
    { ...via, id: 'loop', relay_proxy_id: 'exit' },
    { ...via, id: 'missing', relay_proxy_id: 'unknown' },
    { ...via, id: 'child', relay_proxy_id: 'loop' },
  ]
  expect(relayOptions(all, exit)).toEqual([relay, via])
  expect(proxyRouteText({ ...via, relay_label: relay.label })).toBe(
    '经 中转 A 中转'
  )
})
