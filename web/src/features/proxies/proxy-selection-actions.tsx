import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { runProxySelection, type ProxySelectionAction } from './proxy-selection'
import { useRefreshProxies } from './queries'

const labels = {
  probe: '测通',
  geo: '测地理',
  enable: '启用',
  disable: '禁用',
  delete: '删除',
}
export function ProxySelectionActions({
  ids,
  canManage,
  onComplete,
  onBusy,
}: {
  ids: string[]
  canManage: boolean
  onComplete: (success: string[]) => void
  onBusy: (busy: boolean) => void
}) {
  const [confirmation, setConfirmation] = useState<{
    action: 'disable' | 'delete'
    ids: string[]
  } | null>(null)
  const [failures, setFailures] = useState<string[]>([])
  const refresh = useRefreshProxies()
  const batch = useMutation({
    mutationFn: ({
      ids,
      action,
    }: {
      ids: string[]
      action: ProxySelectionAction
    }) => runProxySelection(ids, action, api),
    onMutate: () => onBusy(true),
    onSuccess: async (result, { action }) => {
      setConfirmation(null)
      setFailures(result.failed.map((row) => row.id))
      onComplete(result.success)
      const message =
        labels[action] +
        '完成：成功 ' +
        result.success.length +
        '，失败 ' +
        result.failed.length
      if (result.failed.length) toast.warning(message)
      else toast.success(message)
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
    onSettled: () => onBusy(false),
  })
  return (
    <>
      <div
        className='flex flex-wrap items-center gap-2'
        aria-label='所选代理批量操作'
      >
        {(['probe', 'geo', 'enable', 'disable', 'delete'] as const)
          .filter((action) => canManage || action === 'delete')
          .map((action) => (
            <Button
              key={action}
              size='sm'
              variant='outline'
              disabled={!ids.length || batch.isPending}
              onClick={() => {
                if (action === 'disable' || action === 'delete')
                  setConfirmation({ action, ids: [...ids] })
                else batch.mutate({ action, ids: [...ids] })
              }}
            >
              {labels[action]}所选（{ids.length}）
            </Button>
          ))}
        {batch.isPending ? (
          <span role='status' className='text-xs text-muted-foreground'>
            正在处理所选代理…
          </span>
        ) : null}
      </div>
      {failures.length ? (
        <p role='alert' className='text-xs text-destructive'>
          失败项目保留勾选：{failures.join('、')}
        </p>
      ) : null}
      <ConfirmDialog
        open={!!confirmation}
        onOpenChange={(open) => {
          if (!open && !batch.isPending) setConfirmation(null)
        }}
        title={confirmation ? labels[confirmation.action] + '所选代理' : ''}
        desc={
          confirmation?.action === 'delete'
            ? '将删除所选 ' +
              confirmation.ids.length +
              ' 条代理；绑定关系和调度受现有接口保护，失败项目会保留。'
            : '将禁用所选 ' +
              (confirmation?.ids.length || 0) +
              ' 条代理，关联账号会停止接收新调度。'
        }
        confirmText='确认操作'
        cancelBtnText='取消'
        destructive
        isLoading={batch.isPending}
        handleConfirm={() => {
          if (confirmation) batch.mutate(confirmation)
        }}
      />
    </>
  )
}
