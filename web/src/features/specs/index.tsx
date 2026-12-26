import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PageHeader } from '@/components/page-header'
import { routingQueryOptions } from '@/features/settings/queries'

/** Docker resource defaults. Per-account hardware and identity are edited on the account. */
export function SpecsPage() {
  const qc = useQueryClient()
  const routing = useQuery(routingQueryOptions())
  const [memory, setMemory] = useState<string | null>(null)
  const value =
    memory ??
    (routing.data?.vm as { memory?: string } | undefined)?.memory ??
    '512m'
  const save = useMutation({
    mutationFn: () =>
      api('/api/panel/routing', {
        method: 'PUT',
        body: JSON.stringify({
          vm: { memory: value, default_runtime: 'docker' },
        }),
      }),
    onSuccess: () => {
      toast.success('默认内存已保存')
      void qc.invalidateQueries({ queryKey: routingQueryOptions().queryKey })
      setMemory(null)
    },
    onError: (error: Error) => toast.error(error.message),
  })
  return (
    <div className='space-y-5 p-4'>
      <PageHeader
        title='Docker 默认资源'
        description='每个账号使用独立 Docker 容器。创建时可以自定义实际资源、设备信息和指纹。'
      />
      <section className='max-w-xl space-y-3 rounded-lg border p-4'>
        <Label htmlFor='default-docker-memory'>新账号默认内存上限</Label>
        <Input
          id='default-docker-memory'
          value={value}
          onChange={(e) => setMemory(e.target.value)}
          placeholder='512m / 2g'
        />
        <p className='text-sm text-muted-foreground'>
          允许 256 MiB 至 128 GiB；CPU
          配额和设备资料可在创建表单或账号详情中修改。磁盘使用宿主挂载目录，不提供独立容量配额。
        </p>
        <Button
          disabled={save.isPending || memory === null}
          onClick={() => save.mutate()}
        >
          保存默认值
        </Button>
        {routing.error ? <p role='alert'>{routing.error.message}</p> : null}
      </section>
    </div>
  )
}
