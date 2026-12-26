import type { VmProxySnap } from './panel-vm'

export type ProxyPoolPayload = {
  pool_relay_supported?: boolean
  proxies?: VmProxySnap[]
  totals?: Record<string, unknown>
  config?: Record<string, unknown>
  error?: string
}
