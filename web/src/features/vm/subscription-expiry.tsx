import { useQuery } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { api } from '@/lib/api'
import { fmtExpiresAt } from '@/lib/format'
import { cn } from '@/lib/utils'
import { isCodexVm } from '@/lib/vm-kind'
import { useVmPerms } from '@/features/vm/vm-perms'

/** Older running control planes omit this field from the panel view, while
 * their admin VM summary already includes it. This fallback needs no restart. */
export function SubscriptionExpiry({
  vm,
  className,
}: {
  vm: Vm
  className?: string
}) {
  const admin = useVmPerms().admin
  const gpt = isCodexVm(vm)
  const legacy = useQuery({
    queryKey: ['panel', 'subscription-expiry'],
    enabled: gpt && admin && vm.chatgpt_subscription_active_until === undefined,
    queryFn: async () => {
      const data = await api<{ vms: Vm[] }>('/admin/vms')
      return Object.fromEntries(
        (data.vms || []).map((item) => [
          item.id,
          item.chatgpt_subscription_active_until ?? null,
        ])
      )
    },
    staleTime: 60_000,
    retry: false,
  })
  if (!gpt) return null
  const raw =
    vm.chatgpt_subscription_active_until === undefined
      ? legacy.data?.[vm.id]
      : vm.chatgpt_subscription_active_until
  const date = raw && Number.isFinite(Date.parse(raw)) ? raw : null
  return (
    <span
      className={cn('text-xs text-muted-foreground', className)}
      title={
        date
          ? `凭证记录的订阅结束时间：${fmtExpiresAt(date)}；可能滞后于续费。`
          : '凭证未提供订阅结束时间'
      }
    >
      订阅到期{' '}
      {date
        ? fmtExpiresAt(date)
        : legacy.isFetching
          ? '读取中…'
          : legacy.isError
            ? '读取失败'
            : '未提供'}
    </span>
  )
}
