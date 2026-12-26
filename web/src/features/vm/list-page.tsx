import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Input } from '@/components/ui/input'
import { ChoiceTiles } from '@/components/choice-tiles'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { SlotIdentity } from '@/components/platform-chip'
import { meQueryOptions } from '@/features/auth/queries'
import { usageQueryOptions } from '@/features/overview/queries'
import { AccountInventory } from './account-inventory'
import { CreateVmDialog } from './create-vm-dialog'
import { vmsListQueryOptions } from './queries'
import { usePoolSeatStream } from './use-pool-seat-stream'
import { VmActionsProvider } from './vm-actions-provider'
import { vmPermsFor } from './vm-perms'

export function VmListPage() {
  const me = useQuery(meQueryOptions())
  const vmsQ = useQuery(vmsListQueryOptions(5000))
  usePoolSeatStream()
  const usage = useQuery({
    ...usageQueryOptions(),
    enabled: me.data?.role === 'admin',
  })
  const qc = useQueryClient()
  const [resetTarget, setResetTarget] = useState<Vm | null>(null)
  const [resetMode, setResetMode] = useState<'keep' | 'traits'>('keep')
  const [resetInput, setResetInput] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Vm | null>(null)
  const [deleteInput, setDeleteInput] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const resetVm = useMutation({
    mutationFn: ({ id, mode }: { id: string; mode: 'keep' | 'traits' }) =>
      api(`/api/panel/vms/${encodeURIComponent(id)}/reset`, {
        method: 'POST',
        body: JSON.stringify({ mode }),
      }),
    onSuccess: async (_data, { mode }) => {
      toast.success(mode === 'keep' ? '已保留原数据重建' : '已按新特征重建')
      setResetTarget(null)
      setResetInput('')
      await qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const deleteVm = useMutation({
    mutationFn: (id: string) =>
      api(`/api/panel/vms/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.success('已删除')
      setDeleteTarget(null)
      setDeleteInput('')
      await qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const vms = vmsQ.data?.items || []
  const canCreate =
    me.data?.role === 'admin' ||
    (me.data?.role === 'user' && (me.data.vm_create_quota || 0) > 0)
  const perms = vmPermsFor(me.data?.role)
  return (
    <VmActionsProvider
      accounts={usage.data?.accounts}
      onReset={
        perms.admin
          ? (vm) => {
              setResetInput('')
              setResetTarget(vm)
            }
          : undefined
      }
      onDelete={
        perms.remove
          ? (vm) => {
              setDeleteInput('')
              setDeleteTarget(vm)
            }
          : undefined
      }
    >
      <AccountInventory
        vms={vms}
        accounts={usage.data?.accounts}
        loading={vmsQ.isLoading}
        error={vmsQ.error}
        admin={perms.admin}
        credential={perms.credential}
        canCreate={canCreate}
        onCreate={() => setCreateOpen(true)}
      >
        <ConfirmDialog
          open={!!resetTarget}
          onOpenChange={(open) => {
            if (!open) {
              setResetTarget(null)
              setResetInput('')
            }
          }}
          title='重建槽位'
          desc={
            resetTarget ? (
              <>
                <p className='flex min-w-0 items-center gap-1.5'>
                  <SlotIdentity vm={resetTarget} compact />
                  <span className='shrink-0 text-muted-foreground'>
                    · {resetTarget.id}
                  </span>
                </p>
                <p className='mt-2'>
                  本地槽和集群槽都换当前 kernel、cli-node 与 Go 遥测后的容器。
                </p>
              </>
            ) : (
              ''
            )
          }
          confirmText={resetMode === 'keep' ? '保留原数据重建' : '重建新特征'}
          cancelBtnText='取消'
          destructive={resetMode === 'traits'}
          disabled={resetInput.trim() !== resetTarget?.id}
          isLoading={resetVm.isPending}
          handleConfirm={() => {
            if (resetTarget)
              resetVm.mutate({ id: resetTarget.id, mode: resetMode })
          }}
        >
          <ChoiceTiles
            label='重建方式'
            value={resetMode}
            onChange={setResetMode}
            choices={[
              {
                value: 'keep',
                title: '保留原数据重建',
                detail: '留下凭证、指纹、主机名和统计，只换容器里的服务。',
              },
              {
                value: 'traits',
                title: '重建新特征',
                detail:
                  '清掉凭证和家目录，重新生成主机名、machine-id 和设备特征。',
              },
            ]}
          />
          <Input
            autoFocus
            autoComplete='off'
            spellCheck={false}
            placeholder={resetTarget?.id}
            aria-label='确认 ID'
            value={resetInput}
            onChange={(e) => setResetInput(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                resetInput.trim() === resetTarget?.id &&
                !resetVm.isPending &&
                resetTarget
              ) {
                resetVm.mutate({ id: resetTarget.id, mode: resetMode })
              }
            }}
          />
        </ConfirmDialog>
        <ConfirmDialog
          open={!!deleteTarget}
          onOpenChange={(open) => {
            if (!open) {
              setDeleteTarget(null)
              setDeleteInput('')
            }
          }}
          title='删除'
          desc={
            deleteTarget ? (
              <>
                <p className='flex min-w-0 items-center gap-1.5'>
                  <SlotIdentity vm={deleteTarget} compact />
                  <span className='shrink-0 text-muted-foreground'>
                    · {deleteTarget.id}
                  </span>
                </p>
                <p className='mt-2 text-destructive'>
                  删除槽位不可恢复：容器、家目录、凭证与代理绑定一并清除。还有其他槽位时，活跃槽位需先切换活跃再删。
                </p>
              </>
            ) : (
              ''
            )
          }
          confirmText='删除'
          cancelBtnText='取消'
          destructive
          disabled={deleteInput.trim() !== deleteTarget?.id}
          isLoading={deleteVm.isPending}
          handleConfirm={() => {
            if (deleteTarget) deleteVm.mutate(deleteTarget.id)
          }}
        >
          <Input
            autoFocus
            autoComplete='off'
            spellCheck={false}
            placeholder={deleteTarget?.id}
            aria-label='确认 ID'
            value={deleteInput}
            onChange={(e) => setDeleteInput(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                deleteInput.trim() === deleteTarget?.id &&
                !deleteVm.isPending
              ) {
                deleteVm.mutate(deleteTarget.id)
              }
            }}
          />
        </ConfirmDialog>
        <CreateVmDialog open={createOpen} onOpenChange={setCreateOpen} />
      </AccountInventory>
    </VmActionsProvider>
  )
}
