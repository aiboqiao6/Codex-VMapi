import { isLocalEgressProxy } from '../vm/egress.mjs'
import { proxyBlockedReason } from '../vm/proxy-policy.mjs'

export function vmHasProxyPath(vm) {
  if (!vm) return false
  if (proxyBlockedReason(vm.proxy)) return false
  if (isLocalEgressProxy(vm.proxy)) return true
  if (vm.proxy_cli_enabled && (vm.proxy?.url || vm.proxy?.host || vm.proxy_id)) return true
  return !!(vm.proxy?.url || (vm.proxy?.host && vm.proxy?.port))
}
