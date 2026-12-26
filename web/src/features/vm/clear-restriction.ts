import type { Vm } from '@/types/panel-vm'
import { api } from '@/lib/api'
import {
  accountCooldownTone,
  vmCircuit,
  vmCircuitTitle,
  vmCooldown,
  vmCooldownTitle,
} from '@/lib/vm-status'

/**
 * 「清冷却」一个按钮收口：清运行时冷却；熔断未关闭时一并重置熔断。
 * 操作员不需要分辨槽位是在冷却还是在熔断。
 */
export async function clearVmRestriction(vm: Vm): Promise<string | undefined> {
  const id = encodeURIComponent(vm.id)
  const result = await api<{ warning?: string }>(`/api/panel/vms/${id}/cooldown/clear`, {
    method: 'POST',
    body: JSON.stringify({}),
  })
  if (vmCircuit(vm)) {
    await api(`/api/panel/vms/${id}/circuit/reset`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  }
  return result?.warning || undefined
}

/** 冷却或熔断未关闭时返回原因文案；无可恢复的限制返回 null。 */
export function restrictionTitle(vm: Vm): string | null {
  if (vmCircuit(vm)) return vmCircuitTitle(vm)
  if (vm.maintenance) return '退出维护并恢复调度'
  if (vm.codex_backend === 'official_native' && vm.schedulable === false) return '重新启用调度'
  const health = vm.account_health?.status
  if (health === 'testing' || health === 'review_required')
    return '待鹈鹕复测或评审'
  const cooldown = accountCooldownTone(vm)
  if (cooldown?.key === 'cool') return cooldown.text
  if (vmCooldown(vm)) return vmCooldownTitle(vm)
  return null
}
