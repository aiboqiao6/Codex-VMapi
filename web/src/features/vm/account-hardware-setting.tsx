import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  DockerHardwareFields,
  type DockerHardware,
} from './docker-hardware-fields'
import { useVmPerms } from './vm-perms'

export function AccountHardwareSetting({ vm }: { vm: Vm }) {
  const canEdit = useVmPerms().admin && !vm.node_id
  const qc = useQueryClient()
  const [draft, setDraft] = useState<DockerHardware | null>(null)
  const data = useQuery({
    queryKey: ['panel', 'hardware', vm.id],
    queryFn: () =>
      api<DockerHardware>(
        `/api/panel/vms/${encodeURIComponent(vm.id)}/hardware`
      ),
    enabled: canEdit,
  })
  const save = useMutation({
    mutationFn: () => {
      if (!draft || !data.data) throw new Error('请先读取硬件配置')
      // Submit only edited fields, so unchanged empty generated UUIDs remain valid.
      const identity = Object.fromEntries(
        Object.entries(draft.identity).filter(
          ([k, v]) => v !== data.data.identity[k]
        )
      )
      const resources = Object.fromEntries(
        Object.entries(draft.resources).filter(
          ([k, v]) =>
            v !== data.data.resources[k as keyof DockerHardware['resources']]
        )
      )
      return api<DockerHardware>(
        `/api/panel/vms/${encodeURIComponent(vm.id)}/hardware`,
        { method: 'POST', body: JSON.stringify({ identity, resources }) }
      )
    },
    onSuccess: (result) => {
      setDraft(null)
      qc.setQueryData(['panel', 'hardware', vm.id], result)
      void qc.invalidateQueries({ queryKey: ['panel', 'vm', vm.id] })
      void qc.invalidateQueries({ queryKey: ['panel', 'vms'] })
      toast.success(
        result.restart_required
          ? '已保存；设备身份在下次停止后启动时完整生效'
          : '硬件配置已更新'
      )
    },
    onError: (error: Error) => toast.error(error.message),
  })
  if (!canEdit) return null
  return (
    <section className='space-y-3 rounded-lg border p-3'>
      <h3 className='text-sm font-medium'>Docker 硬件与设备信息</h3>
      {data.isPending ? (
        <p role='status'>正在读取设备配置…</p>
      ) : data.error ? (
        <p role='alert'>{data.error.message}</p>
      ) : data.data ? (
        <>
          <DockerHardwareFields
            prefix={`hardware-${vm.id}`}
            value={draft || data.data}
            onChange={setDraft}
            disabled={save.isPending}
          />
          {data.data.restart_required ? (
            <p className='text-sm text-amber-600'>
              部分设备身份已保存，停止后启动账号以完整应用。
            </p>
          ) : null}
          <div className='flex gap-2'>
            <Button
              disabled={!draft || save.isPending}
              onClick={() => save.mutate()}
            >
              保存并应用
            </Button>
            <Button
              variant='outline'
              disabled={!draft || save.isPending}
              onClick={() => setDraft(null)}
            >
              取消编辑
            </Button>
          </div>
        </>
      ) : null}
    </section>
  )
}
