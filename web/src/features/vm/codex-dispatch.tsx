import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Switch } from '@/components/ui/switch'
import { vmQueryOptions, vmsListQueryOptions } from './queries'
import { useVmPerms } from './vm-perms'

export function useDispatchToggle(vm: Vm, flag: 'fast' | 'rush') {
  const qc = useQueryClient()
  const mutationKey = ['panel', 'codex-dispatch', vm.id, flag]
  const pending = useIsMutating({ mutationKey }) > 0
  const mutation = useMutation({
    mutationKey,
    mutationFn: (enabled: boolean) =>
      api('/api/panel/vms/' + encodeURIComponent(vm.id) + '/codex-dispatch', {
        method: 'PUT',
        body: JSON.stringify({ [flag]: enabled }),
      }),
    onSuccess: async (_, enabled) => {
      await Promise.all(
        [
          vmQueryOptions(vm.id).queryKey,
          vmsListQueryOptions().queryKey,
          ['panel', 'account-capacity'],
          ['panel', 'dashboard'],
        ].map((queryKey) => qc.invalidateQueries({ queryKey }))
      )
      toast.success(
        (enabled ? '已开启' : '已关闭') +
          (flag === 'fast' ? ' Fast' : '速刷模式')
      )
    },
    onError: (error: Error) => toast.error(error.message),
  })
  return {
    checked: vm.codex_dispatch?.[flag] === true,
    pending,
    toggle: mutation.mutate,
  }
}

export function FastSwitch({ vm }: { vm: Vm }) {
  const { admin } = useVmPerms()
  const fast = useDispatchToggle(vm, 'fast')
  if (!admin || vm.codex_backend !== 'official_native') return null
  return (
    <label
      className='inline-flex shrink-0 cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground has-[[aria-checked=true]]:text-primary'
      title='开启请求优先服务，可能增加额度消耗；关闭跟随客户端'
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      Fast
      <Switch
        aria-label={`${vm.name || vm.id} Fast`}
        checked={fast.checked}
        onCheckedChange={fast.toggle}
        disabled={fast.pending}
        className='h-4 w-7 [&_[data-slot=switch-thumb]]:size-3.5'
      />
    </label>
  )
}

export function RushStatus({ vm }: { vm: Vm }) {
  if (!vm.codex_dispatch?.rush) return null
  return (
    <span className='inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-semibold text-violet-800 dark:bg-violet-400/20 dark:text-violet-200'>
      <span
        className='size-1.5 rounded-full bg-violet-500 dark:bg-violet-300'
        aria-hidden
      />
      速刷
    </span>
  )
}
