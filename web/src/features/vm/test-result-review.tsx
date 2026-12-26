import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { useVmPerms } from './vm-perms'

type Review = { id: string; text: string }

/** Reuse the durable review and its revision guard; never judge an older test. */
export function TestResultReview({
  vmId,
  text,
}: {
  vmId: string
  text: string
}) {
  const perms = useVmPerms()
  const qc = useQueryClient()
  const [verdict, setVerdict] = useState<'healthy' | 'degraded' | null>(null)
  const review = useQuery({
    queryKey: ['panel', 'test-result-review', vmId, text],
    queryFn: () =>
      api<Review>(`/api/panel/vms/${encodeURIComponent(vmId)}/account-review`),
    enabled: perms.admin && !verdict,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.text === text ? false : 2000,
  })
  const matches = review.data?.text === text
  const submit = useMutation({
    mutationFn: (value: 'healthy' | 'degraded') => {
      if (!matches || !review.data?.id)
        throw new Error('当前测试结果尚未进入人工评审，请稍后重试')
      return api(`/api/panel/vms/${encodeURIComponent(vmId)}/account-review`, {
        method: 'POST',
        body: JSON.stringify({ review_id: review.data.id, verdict: value }),
      })
    },
    onSuccess: (_data, value) => {
      setVerdict(value)
      toast.success(value === 'healthy' ? '已标记正常' : '已标记降智并暂停调度')
      for (const key of [
        ['panel', 'account-reviews'],
        ['panel', 'vm', vmId],
        ['panel', 'vms'],
      ])
        void qc.invalidateQueries({ queryKey: key })
    },
    onError: (error: Error) => {
      toast.error(error.message)
      void review.refetch()
    },
  })
  if (!perms.admin) return null
  return (
    <div className='space-y-2 rounded-md border p-3'>
      <p className='text-sm font-medium'>是否降智</p>
      {verdict ? (
        <p role='status' className='text-sm'>
          {verdict === 'healthy' ? '已判定：正常' : '已判定：降智，保持冷却'}
        </p>
      ) : (
        <>
          <div className='flex flex-wrap gap-2'>
            <Button
              size='sm'
              disabled={!matches || submit.isPending || review.isFetching}
              onClick={() => submit.mutate('healthy')}
            >
              正常 · 不降智
            </Button>
            <Button
              size='sm'
              variant='destructive'
              disabled={!matches || submit.isPending || review.isFetching}
              onClick={() => submit.mutate('degraded')}
            >
              降智 · 暂停调度
            </Button>
          </div>
          <p role='status' className='text-xs text-muted-foreground'>
            {matches
              ? '正常仅解除自动隔离；降智会保持冷却，按设置时间复测。'
              : '等待本次测试的评审记录。自定义 Prompt 或未开启账号质量测试时，不会生成评审记录。'}
          </p>
        </>
      )}
    </div>
  )
}
