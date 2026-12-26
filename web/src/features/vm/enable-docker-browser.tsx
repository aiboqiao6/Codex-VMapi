import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { vmQueryOptions, vmsListQueryOptions } from './queries'

type BrowserOption = { id: string; name: string; version: string }

export function EnableDockerBrowser({ vm, onEnabled }: { vm: Vm; onEnabled: (vm: Vm) => void }) {
  const qc = useQueryClient()
  const [kernel, setKernel] = useState('')
  const eligible = vm.codex_backend === 'official_native' && !vm.node_id && vm.status === 'stopped'
  const choices = useQuery({
    queryKey: ['browser-options'],
    queryFn: () => api<{ kernels: BrowserOption[] }>('/api/panel/browser-options'),
    enabled: eligible,
  })
  const selection = kernel || choices.data?.kernels[0]?.id || ''
  const enable = useMutation({
    mutationFn: () => api<{ vm: Vm }>(`/api/panel/vms/${encodeURIComponent(vm.id)}/browser/enable`, {
      method: 'POST',
      body: JSON.stringify({ kernel: selection }),
    }),
    onSuccess: ({ vm: current }) => {
      onEnabled(current)
      void qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey })
      void qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (vm.codex_backend !== 'official_native' || vm.node_id) return null
  if (!eligible) return <p className='text-sm text-muted-foreground'>旧容器可在维护窗口停止后启用 Docker 浏览器。</p>
  return (
    <div className='flex flex-wrap items-end gap-2 rounded-md border p-3'>
      <label className='grid gap-1 text-xs font-medium'>
        浏览器内核
        <select value={selection} onChange={(event) => setKernel(event.target.value)}
          className='h-8 rounded-md border bg-background px-2 text-sm'>
          {!choices.data?.kernels.length && <option value=''>无可用浏览器内核</option>}
          {choices.data?.kernels.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {entry.version}</option>)}
        </select>
      </label>
      <Button size='sm' variant='outline' disabled={!selection || enable.isPending}
        onClick={() => enable.mutate()}>启用 Docker 浏览器</Button>
      {choices.error && <span role='alert' className='text-xs text-destructive'>{choices.error.message}</span>}
    </div>
  )
}
