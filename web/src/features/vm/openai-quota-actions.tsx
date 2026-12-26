import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { RefreshCw, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { vmQueryOptions, vmsListQueryOptions } from '@/features/vm/queries'
import { useVmPerms } from '@/features/vm/vm-perms'

type QuotaPayload = {
  reset_credits?: {
    available_count?: number
    credits?: Array<{ expires_at?: string }>
  } | null
  warning?: string
  deduplicated?: boolean
}

function useOpenaiQuotaActions(vm: Vm) {
  const qc = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const available = vm.reset_credits?.available_count ?? null

  const refreshAll = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['panel', 'account-capacity'] }),
      qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey }),
      qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
      qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
    ])
  }

  const queryQuota = useMutation({
    mutationFn: () =>
      api<QuotaPayload>(
        `/api/panel/vms/${encodeURIComponent(vm.id)}/openai-quota/refresh`,
        { method: 'POST', signal: AbortSignal.timeout(90_000) }
      ),
    onSuccess: async (data) => {
      await refreshAll()
      if (!data.deduplicated) toast.success('已读取 Codex 客户端最新额度')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const resetQuota = useMutation({
    mutationFn: () =>
      api<QuotaPayload>(
        `/api/panel/vms/${encodeURIComponent(vm.id)}/openai-quota/reset`,
        { method: 'POST', signal: AbortSignal.timeout(90_000) }
      ),
    onSuccess: async (data) => {
      setConfirm(false)
      await refreshAll()
      if (data?.warning === 'reset_credit_cache_refresh_failed') {
        toast.success('已使用一张重置券，额度将在下一份客户端快照到达后更新')
        return
      }
      toast.success('已使用一张重置券')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return {
    available,
    confirm,
    queryQuota,
    resetQuota,
    setConfirm,
    busy: queryQuota.isPending || resetQuota.isPending,
  }
}

export function OpenaiQuotaActions({
  vm,
  compact = false,
}: {
  vm: Vm
  compact?: boolean
}) {
  const { available, busy, confirm, queryQuota, resetQuota, setConfirm } =
    useOpenaiQuotaActions(vm)
  const canUse = useVmPerms().credential

  if (!canUse) return null
  const resetLabel = compact ? '重置券' : '使用重置券'
  const creditCount = available == null ? '待同步' : `${available} 张`

  return (
    <div
      className={cn('flex flex-wrap items-center gap-1', !compact && 'gap-2')}
      data-row-actions
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Button
        size='sm'
        variant={compact ? 'ghost' : 'outline'}
        disabled={busy}
        title='从 Codex 客户端刷新额度'
        className={
          compact
            ? 'h-6 gap-1 px-1.5 text-[11px] text-muted-foreground'
            : undefined
        }
        onClick={() => queryQuota.mutate()}
      >
        <RefreshCw
          className={cn('size-3', queryQuota.isPending && 'animate-spin')}
        />
        {queryQuota.isPending ? '同步中' : '同步额度'}
      </Button>
      <Button
        size='sm'
        variant={compact ? 'ghost' : 'destructive'}
        disabled={
          busy || !vm.has_token || vm.status !== 'running' || available === 0
        }
        title={
          available == null
            ? '由官方客户端确认重置券是否可用'
            : `消费 1 / ${available} 张上游重置券`
        }
        className={
          compact
            ? 'h-6 gap-1 px-1.5 text-[11px] text-muted-foreground disabled:text-muted-foreground/50'
            : undefined
        }
        onClick={() => setConfirm(true)}
      >
        <RotateCcw
          className={cn('size-3', resetQuota.isPending && 'animate-spin')}
        />
        {resetQuota.isPending ? '使用中' : `${resetLabel}（${creditCount}）`}
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title='使用一张重置券'
        desc={
          available == null
            ? '由官方客户端确认重置券是否可用。成功时将消费一张。'
            : `将消费 1 / ${available} 张上游重置券，不可退回。`
        }
        confirmText='确认使用'
        destructive
        isLoading={resetQuota.isPending}
        handleConfirm={() => resetQuota.mutate()}
      />
    </div>
  )
}
