import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { useVmPerms } from './vm-perms'

type Alert = {
  id: string
  vm_id: string | null
  message: string
  created_at: string
}

export function AccountAlertInbox() {
  const perms = useVmPerms()
  const qc = useQueryClient()
  const alerts = useQuery({
    queryKey: ['panel', 'account-alerts'],
    queryFn: () => api<{ items: Alert[] }>('/api/panel/account-alerts'),
    enabled: perms.admin,
    refetchInterval: 15_000,
    refetchIntervalInBackground: true,
    retry: false,
  })
  const dismiss = useMutation({
    mutationFn: (id: string) =>
      api('/api/panel/account-alerts', {
        method: 'POST',
        body: JSON.stringify({ id }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['panel', 'account-alerts'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  if (!perms.admin || !alerts.data?.items.length) return null
  return (
    <aside
      aria-label='账号异常提醒'
      className='mx-4 my-2 max-h-48 space-y-2 overflow-auto rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm'
    >
      {alerts.data.items
        .slice()
        .reverse()
        .map((item) => (
          <div key={item.id} className='flex flex-wrap items-center gap-2'>
            <span className='flex-1'>
              {item.vm_id ? `${item.vm_id} · ` : ''}
              {item.message}
            </span>
            <time className='text-xs text-muted-foreground'>
              {new Date(item.created_at).toLocaleString()}
            </time>
            <Button
              size='sm'
              variant='outline'
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate(item.id)}
            >
              已知晓
            </Button>
          </div>
        ))}
    </aside>
  )
}
