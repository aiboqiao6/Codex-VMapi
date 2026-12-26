import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ModelOutput } from './model-output'
import { useVmPerms } from './vm-perms'

type ReviewItem = { vm_id: string; name: string; review_id: string }
type Review = { id: string; text: string; model: string; created_at: string }

export function AccountReviewDialog({
  vmId,
  name,
  open,
  onOpenChange,
}: {
  vmId: string
  name: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const qc = useQueryClient()
  const [reason, setReason] = useState('')
  const review = useQuery({
    queryKey: ['panel', 'account-review', vmId],
    queryFn: () =>
      api<Review>(`/api/panel/vms/${encodeURIComponent(vmId)}/account-review`),
    enabled: open,
    retry: false,
    staleTime: 0,
  })
  const submit = useMutation({
    mutationFn: (verdict: 'healthy' | 'degraded') =>
      api(`/api/panel/vms/${encodeURIComponent(vmId)}/account-review`, {
        method: 'POST',
        body: JSON.stringify({ review_id: review.data?.id, verdict, reason }),
      }),
    onSuccess: () => {
      toast.success('人工评审已保存')
      onOpenChange(false)
      setReason('')
      void qc.invalidateQueries({ queryKey: ['panel', 'account-reviews'] })
      void qc.invalidateQueries({ queryKey: ['panel', 'vm', vmId] })
      void qc.invalidateQueries({ queryKey: ['panel', 'vms'] })
    },
    onError: (error: Error) => {
      toast.error(error.message)
      void review.refetch()
      void qc.invalidateQueries({ queryKey: ['panel', 'account-reviews'] })
    },
  })
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='flex max-h-[90vh] flex-col overflow-hidden sm:max-w-4xl'>
        <DialogHeader>
          <DialogTitle>鹈鹕人工评审 · {name}</DialogTitle>
          <DialogDescription>
            确认鸟喙、身体、自行车、骑行结构和动画是否符合要求。正常仅解除自动隔离；降智后继续暂停调度，默认两天后复测。
          </DialogDescription>
        </DialogHeader>
        {review.isPending ? <p role='status'>正在读取测试结果…</p> : null}
        {review.error ? (
          <p role='alert' className='text-destructive'>
            {review.error.message}
          </p>
        ) : null}
        {review.data && !review.error ? (
          <>
            <div className='min-h-0 flex-1 space-y-3 overflow-y-auto pr-1'>
              <p className='text-xs text-muted-foreground'>
                {review.data.model} ·{' '}
                {new Date(review.data.created_at).toLocaleString()}
              </p>
              <ModelOutput key={review.data.id} text={review.data.text} />
              <div className='space-y-2'>
                <Label htmlFor={`review-reason-${vmId}`}>
                  评审备注（可选）
                </Label>
                <Textarea
                  id={`review-reason-${vmId}`}
                  maxLength={1000}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </div>
            </div>
            <div className='flex shrink-0 flex-wrap gap-2 border-t pt-3'>
              <Button
                disabled={submit.isPending || review.isFetching}
                onClick={() => submit.mutate('healthy')}
              >
                正常 · 解除隔离
              </Button>
              <Button
                variant='destructive'
                disabled={submit.isPending || review.isFetching}
                onClick={() => submit.mutate('degraded')}
              >
                降智 · 保持冷却
              </Button>
              <Button
                variant='outline'
                disabled={submit.isPending}
                onClick={() => onOpenChange(false)}
              >
                稍后评审
              </Button>
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

/** Persistent panel reminder complements the macOS watchdog's native notification. */
export function AccountReviewInbox() {
  const perms = useVmPerms()
  const [selected, setSelected] = useState<ReviewItem | null>(null)
  const pending = useQuery({
    queryKey: ['panel', 'account-reviews'],
    queryFn: () => api<{ items: ReviewItem[] }>('/api/panel/account-reviews'),
    enabled: perms.admin,
    refetchInterval: 15_000,
    refetchIntervalInBackground: true,
    retry: false,
  })
  const items = pending.data?.items || []
  if (!perms.admin || (!items.length && !selected)) return null
  return (
    <>
      {items.length ? (
        <aside
          role='status'
          className='mx-4 my-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm'
        >
          <span className='font-medium'>
            {items.length} 个鹈鹕结果待人工评审 · 相关账号暂停调度
          </span>
          {items.map((item) => (
            <Button
              key={item.vm_id}
              size='sm'
              variant='outline'
              onClick={() => setSelected(item)}
            >
              评审 {item.name}
            </Button>
          ))}
        </aside>
      ) : null}
      {selected ? (
        <AccountReviewDialog
          key={selected.review_id}
          vmId={selected.vm_id}
          name={selected.name}
          open
          onOpenChange={(open) => {
            if (!open) setSelected(null)
          }}
        />
      ) : null}
    </>
  )
}
