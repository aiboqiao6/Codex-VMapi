import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { Copy, Download, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { TabsContent } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import {
  antBrowserApi,
  type AntExport,
  type AntStatus,
} from './ant-browser-api'

export function AntBrowserTab({ vm, active }: { vm: Vm; active: boolean }) {
  const qc = useQueryClient()
  const [document, setDocument] = useState<AntExport | null>(null)
  const queryKey = ['panel', 'ant-browser', vm.id]
  const status = useQuery({
    queryKey,
    queryFn: () => antBrowserApi<AntStatus>(vm.id),
    enabled: active && !vm.node_id,
    refetchInterval: active ? 10000 : false,
    retry: false,
  })
  const job = useMutation({
    mutationFn: (action: string) => antBrowserApi<AntExport>(vm.id, action),
    onSuccess: (result, action) => {
      if (action === 'export') setDocument(result)
      else {
        toast.success(
          action === 'start'
            ? '浏览器已打开'
            : action === 'stop'
              ? '浏览器已关闭，网关继续运行'
              : '浏览器环境已创建 / 同步'
        )
        void qc.invalidateQueries({ queryKey })
      }
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const profile = status.data?.profile
  const busy = job.isPending
  const blocked = status.data?.networkAllowed === false
  const json = document ? JSON.stringify(document.payload, null, 2) : ''
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([json], { type: 'application/json' })
    )
    const link = window.document.createElement('a')
    link.href = url
    link.download = vm.id + '-ant-profile.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <TabsContent value='browser' className='space-y-4 pt-4'>
      <section className='space-y-4 rounded-lg border p-4'>
        <div className='flex flex-wrap items-start justify-between gap-3'>
          <div>
            <h2 className='font-medium'>Ant 指纹浏览器</h2>
            <p className='mt-1 text-sm text-muted-foreground'>
              每个 Docker 账号对应一个独立浏览器环境，使用该账号的代理出口。
            </p>
          </div>
          <Button
            variant='ghost'
            size='sm'
            disabled={busy || status.isFetching}
            onClick={() => void status.refetch()}
          >
            <RefreshCw className='mr-1 size-4' />
            刷新状态
          </Button>
        </div>
        {vm.node_id ? (
          <p role='alert'>暂不支持远程节点账号，请使用本机 Docker 账号。</p>
        ) : (
          <>
            {status.isPending ? (
              <p role='status' className='text-sm'>
                正在连接本机 Ant…
              </p>
            ) : status.error ? (
              <p role='alert' className='text-sm text-destructive'>
                {status.error.message}
              </p>
            ) : (
              <>
                <dl className='grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4'>
                  <div>
                    <dt className='text-muted-foreground'>浏览器环境</dt>
                    <dd className='mt-1 font-medium break-all'>
                      {profile?.profileName || '尚未创建'}
                    </dd>
                  </div>
                  <div>
                    <dt className='text-muted-foreground'>窗口状态</dt>
                    <dd className='mt-1 font-medium'>
                      {profile?.running ? '运行中' : profile ? '已关闭' : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className='text-muted-foreground'>逻辑核心</dt>
                    <dd className='mt-1 tabular-nums'>
                      {status.data?.hardware.logicalCpus || '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className='text-muted-foreground'>时区</dt>
                    <dd className='mt-1 break-all'>
                      {status.data?.hardware.timezone || '—'}
                    </dd>
                  </div>
                </dl>
                {blocked ? (
                  <p role='alert' className='text-sm text-amber-600'>
                    此账号处于网络维护保护中，暂时无法创建、导出或打开浏览器。仍可关闭已有浏览器。
                  </p>
                ) : null}
              </>
            )}
            <div className='flex flex-wrap gap-2'>
              <Button
                loading={busy && job.variables === 'sync'}
                disabled={busy || blocked || !!profile?.running}
                variant='outline'
                onClick={() => job.mutate('sync')}
              >
                {profile ? '同步 Docker 配置' : '创建浏览器环境'}
              </Button>
              <Button
                loading={busy && job.variables === 'start'}
                disabled={busy || blocked || !!status.error || status.isPending}
                onClick={() => job.mutate('start')}
              >
                {profile ? '打开浏览器' : '创建并打开浏览器'}
              </Button>
              <Button
                loading={busy && job.variables === 'stop'}
                disabled={busy || !profile?.running}
                variant='outline'
                onClick={() => job.mutate('stop')}
              >
                关闭浏览器
              </Button>
              <Button
                loading={busy && job.variables === 'export'}
                disabled={busy || blocked}
                variant='outline'
                onClick={() => job.mutate('export')}
              >
                查看 / 导出 JSON
              </Button>
            </div>
            <p className='text-xs leading-relaxed text-muted-foreground'>
              在这台 Mac 的 Ant
              中打开窗口；修改硬件或代理后，先关闭浏览器再同步。关闭浏览器不停止
              Docker 或网关。
            </p>
            <p className='text-xs leading-relaxed text-muted-foreground'>
              {status.data?.limitations ||
                '浏览器支持映射逻辑核心、语言和时区，不能完整复刻 CPU 型号、RAM、MAC、主板及磁盘信息。浏览器 Cookie 与 Docker 登录凭据分别保存。'}
            </p>
          </>
        )}
      </section>
      <Dialog
        open={!!document}
        onOpenChange={(open) => {
          if (!open) setDocument(null)
        }}
      >
        <DialogContent className='max-h-[90dvh] overflow-y-auto sm:max-w-3xl'>
          <DialogHeader>
            <DialogTitle>Ant 浏览器环境 JSON · {vm.id}</DialogTitle>
            <DialogDescription>
              {document?.format}{' '}
              请求体。包含代理凭据，请妥善保管；通过本机适配服务转发至 Docker
              绑定的出口。
            </DialogDescription>
          </DialogHeader>
          <Textarea
            aria-label='Ant 浏览器环境 JSON'
            value={json}
            readOnly
            className='h-[45dvh] font-mono text-xs'
          />
          <p className='text-xs text-muted-foreground'>{document?.note}</p>
          <div className='flex gap-2'>
            <Button
              onClick={() => {
                void navigator.clipboard
                  .writeText(json)
                  .then(() => toast.success('JSON 已复制'))
                  .catch(() =>
                    toast.error('复制失败，请选择文本复制或下载 JSON')
                  )
              }}
            >
              <Copy className='mr-1 size-4' />
              复制 JSON
            </Button>
            <Button variant='outline' onClick={download}>
              <Download className='mr-1 size-4' />
              下载 JSON
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </TabsContent>
  )
}
