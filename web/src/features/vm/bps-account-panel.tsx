import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { SettingRow } from '@/components/setting-row'

type BpsState = {
  enabled: boolean
  supported: boolean
  credential_ready: boolean
  runtime?: {
    login?: { id: string; status: string; url?: string; code?: string }
  }
}

export function BpsAccountPanel({ vm }: { vm: Vm }) {
  const endpoint = '/api/panel/vms/' + encodeURIComponent(vm.id) + '/bps'
  const qc = useQueryClient()
  const [credential, setCredential] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const state = useQuery({
    queryKey: ['panel', 'bps', vm.id],
    queryFn: () =>
      api<BpsState>('/api/panel/vms/' + encodeURIComponent(vm.id) + '/bps'),
    retry: false,
    refetchInterval: (query) =>
      ['starting', 'pending'].includes(
        query.state.data?.runtime?.login?.status || ''
      )
        ? 2000
        : false,
  })
  const action = useMutation({
    mutationFn: async (
      job:
        | { kind: 'switch'; enabled: boolean }
        | { kind: 'credential' | 'login' | 'cancel' }
    ) => {
      if (job.kind === 'switch')
        return api(endpoint, {
          method: 'PUT',
          body: JSON.stringify({ enabled: job.enabled }),
        })
      if (job.kind === 'credential') {
        const value: unknown = JSON.parse(credential)
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new Error('BPS OAuth JSON 必须是对象')
        return api(endpoint + '/credential', {
          method: 'PUT',
          body: JSON.stringify(value),
        })
      }
      return api(
        endpoint + '/login/' + (job.kind === 'login' ? 'start' : 'cancel'),
        { method: 'POST' }
      )
    },
    onSuccess: async (_, job) => {
      if (job.kind === 'credential') setCredential('')
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['panel', 'bps', vm.id] }),
        qc.invalidateQueries({ queryKey: ['panel', 'vm', vm.id] }),
        qc.invalidateQueries({ queryKey: ['panel', 'vms'] }),
      ])
      if (job.kind === 'switch')
        toast.success(
          job.enabled ? '新请求使用 BPS' : '新请求恢复原 Codex 通道'
        )
      if (job.kind === 'credential')
        toast.success('独立 BPS 凭据已导入，开关保持原状态')
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const login = state.data?.runtime?.login
  const pending = ['starting', 'pending'].includes(login?.status || '')
  const disabled = action.isPending || !state.data?.supported
  const copy = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.success('已复制'))
      .catch(() => toast.error('复制失败，请手动选择复制'))
  }
  return (
    <section aria-label='BPS 通道' className='space-y-3 rounded-lg border p-4'>
      <SettingRow
        label='BPS 通道'
        desc='默认关闭。只切换此账号的新请求，正在进行的请求继续完成。'
      >
        <Switch
          aria-label='启用 BPS 通道'
          checked={state.data?.enabled === true}
          disabled={
            action.isPending ||
            !state.data ||
            (!state.data.enabled &&
              (!state.data.supported || !state.data.credential_ready))
          }
          onCheckedChange={(enabled) =>
            action.mutate({ kind: 'switch', enabled })
          }
        />
      </SettingRow>
      {state.isError ? (
        <p role='alert' className='text-xs text-muted-foreground'>
          BPS 设置不可用，请检查后端是否已加载支持 BPS 的更新。
        </p>
      ) : state.data && !state.data.supported ? (
        <p className='text-xs text-muted-foreground'>
          需要带网络保护的本机 GPT Docker 环境。此账号现有容器保持原样。
        </p>
      ) : (
        <>
          <p className='text-xs text-muted-foreground'>
            BPS 使用独立 OAuth，与 Codex
            凭据分开保存。登录与请求都走此账号容器和绑定代理。
            授权完成后再手动开启；不自动刷新 BPS 授权，过期需重新登录。
          </p>
          <p role='status' className='text-xs'>
            {state.data?.credential_ready
              ? 'BPS 凭据已就绪，生成权限需实际测试确认'
              : '尚无有效 BPS 凭据'}
            {login?.status === 'failed'
              ? ' · 授权未完成，请检查代理或重新登录'
              : ''}
            {login?.status === 'completed' ? ' · 独立授权完成' : ''}
          </p>
          <div className='flex flex-wrap gap-2'>
            <Button
              size='sm'
              variant='outline'
              disabled={disabled || pending}
              onClick={() => action.mutate({ kind: 'login' })}
            >
              登录 BPS
            </Button>
            {pending && (
              <Button
                size='sm'
                variant='ghost'
                disabled={action.isPending}
                onClick={() => action.mutate({ kind: 'cancel' })}
              >
                取消 BPS 授权
              </Button>
            )}
          </div>
          {pending && login?.url && (
            <div className='space-y-2'>
              <p className='text-xs text-muted-foreground'>
                在上方 Docker 浏览器中打开授权链接，输入设备码完成授权。
              </p>
              <div className='flex gap-2'>
                <Input aria-label='BPS 授权链接' readOnly value={login.url} />
                <Button
                  size='sm'
                  variant='outline'
                  onClick={() => copy(login.url!)}
                >
                  复制链接
                </Button>
              </div>
              <div className='flex gap-2'>
                <Input
                  aria-label='BPS 设备码'
                  readOnly
                  value={login.code || ''}
                />
                <Button
                  size='sm'
                  variant='outline'
                  onClick={() => copy(login.code || '')}
                >
                  复制设备码
                </Button>
              </div>
            </div>
          )}
          <details className='space-y-2'>
            <summary className='cursor-pointer text-xs'>
              导入独立 BPS OAuth JSON
            </summary>
            <Textarea
              aria-label='BPS OAuth JSON'
              value={credential}
              maxLength={262144}
              onChange={(event) => setCredential(event.target.value)}
              className='font-mono text-xs'
              placeholder='粘贴 bps-local 独立授权文件，不会读取 Codex auth.json'
            />
            <input
              ref={input}
              type='file'
              accept='.json,application/json'
              className='hidden'
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (!file) return
                if (file.size > 262144) {
                  toast.error('BPS OAuth JSON 不能超过 256 KiB')
                  return
                }
                void file
                  .text()
                  .then(setCredential)
                  .catch(() => toast.error('读取文件失败'))
              }}
            />
            <div className='flex flex-wrap gap-2'>
              <Button
                size='sm'
                variant='outline'
                disabled={disabled || pending}
                onClick={() => input.current?.click()}
              >
                选择 BPS 文件
              </Button>
              <Button
                size='sm'
                disabled={disabled || pending || !credential.trim()}
                onClick={() => action.mutate({ kind: 'credential' })}
              >
                导入 BPS 凭据
              </Button>
            </div>
          </details>
          <p className='text-xs text-muted-foreground'>
            每轮需提交完整上下文；支持文本与客户端函数工具，不支持
            previous_response_id、托管搜索、图像生成和内联图片。可在本账号测试页验证有权使用的模型。
          </p>
        </>
      )}
    </section>
  )
}
