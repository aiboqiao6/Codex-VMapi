import type { Vm } from '@/types/panel-vm'
import { isCodexVm } from '@/lib/vm-kind'

export type CredType = 'oauth' | 'none'
export type CredEndpoint = CredType

export function credTypeOf(vm: Vm | undefined): CredType {
  return isCodexVm(vm) && vm?.has_token ? 'oauth' : 'none'
}

export function credTypeLabel(type: CredType): string {
  return type === 'oauth' ? 'OAuth' : '无凭证'
}

export const credEndpointOf = credTypeOf
export const credEndpointLabel = credTypeLabel

export function canRefreshCredential(vm: Vm | undefined): boolean {
  return isCodexVm(vm) && !!vm?.has_refresh
}
