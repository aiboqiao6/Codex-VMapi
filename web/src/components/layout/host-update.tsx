import { useState } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'

type Release = {
  current: string
  installed: string
  latest?: string
  revision?: string
  check_status: 'disabled' | 'failed' | 'ok'
  update_available: boolean
  restart_required: boolean
}

function summary(status: Release) {
  if (status.restart_required)
    return `v${status.installed} 已写入磁盘。请等请求结束后重启网关，再刷新页面。`
  if (status.check_status === 'disabled')
    return '尚未设置更新源。请在宿主机的 .runtime/update-repo 中填写可信私有 Git 仓库地址。'
  if (status.check_status === 'failed')
    return '检查失败，请核对仓库地址、访问权限和版本标签。'
  if (status.update_available)
    return `发现 v${status.latest}。安装会备份并替换网关代码和控制台文件，保留账号与配置。请在空闲时操作。`
  return '当前没有更高的正式版本。'
}

export function HostUpdate() {
  const [status, setStatus] = useState<Release>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'check' | 'install'>()

  async function run(action: 'check' | 'install') {
    setBusy(action)
    setError('')
    try {
      const next =
        action === 'check'
          ? await api<Release>('/api/panel/version', { cache: 'no-store' })
          : await api<Release>('/api/panel/update', {
              method: 'POST',
              body: JSON.stringify({
                confirm: true,
                version: status?.latest,
                revision: status?.revision,
              }),
            })
      setStatus(next)
    } catch (err) {
      setStatus(undefined)
      setError(err instanceof Error ? err.message : '更新请求失败')
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (open && !busy) void run('check')
      }}
    >
      <DialogTrigger asChild>
        <Button variant='ghost' size='sm' className='h-7 text-xs'>
          <RefreshCw className='size-3.5' />
          检查更新
        </Button>
      </DialogTrigger>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>Codex-VMapi 在线更新</DialogTitle>
          <DialogDescription>
            {status ? `运行版本 v${status.current} · ` : ''}
            仅更新网关和控制台，服务不会自动重启。
          </DialogDescription>
        </DialogHeader>
        <p role='status' className='text-sm leading-6 break-words'>
          {busy === 'check'
            ? '正在检查版本…'
            : busy === 'install'
              ? '正在下载、校验并安装…'
              : error || (status && summary(status))}
        </p>
        <DialogFooter>
          <Button
            variant='outline'
            disabled={!!busy}
            onClick={() => void run('check')}
          >
            重新检查
          </Button>
          {status?.update_available && !status.restart_required && (
            <Button disabled={!!busy} onClick={() => void run('install')}>
              <Download />
              确认安装 v{status.latest}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
