import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { accountCooldownTone, residentProtectionUntil, residentCooldownUntil } from '@/lib/vm-status'
import { StatusMark } from '@/components/status-mark'
import { useNow } from '@/hooks/use-now'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { clearVmRestriction, restrictionTitle } from './clear-restriction'
import { vmQueryOptions, vmsListQueryOptions } from './queries'

const selectStyle = 'h-9 rounded-md border bg-background px-2 text-sm'
const reasons = {
  manual: '手动冷却（永久）',
  degraded: '降智冷却',
}

export function ResidentAccountControls({
  vm,
  models,
}: {
  vm: Vm
  models: { id: string }[]
}) {
  const saved = vm.message_schedule
  const degraded = vm.account_health?.status === 'degraded'
  const [enabled, setEnabled] = useState(saved?.enabled ?? true)
  const [timezone, setTimezone] = useState(saved?.timezone || 'Asia/Shanghai')
  const [model, setModel] = useState(saved?.model || '')
  const [effort, setEffort] = useState(saved?.effort || 'medium')
  const [prompt, setPrompt] = useState(saved?.prompt || 'hello')
  const [interval, setInterval] = useState(saved?.interval_minutes ?? 30)
  const [windows, setWindows] = useState(
    saved?.windows || [{ start: '14:00', end: '18:00' }]
  )
  const qc = useQueryClient()
  const base = '/api/panel/vms/' + encodeURIComponent(vm.id)
  const mutate = useMutation({
    mutationFn: ({
      suffix,
      method,
      body,
    }: {
      suffix: string
      method: string
      body?: object
    }) =>
      api(base + '/' + suffix, {
        method,
        body: body ? JSON.stringify(body) : undefined,
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey })
      await qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey })
      toast.success('账号设置已保存')
    },
    onError: (error: Error) => toast.error(error.message),
  })
  return (
    <form
      className='space-y-3 rounded-lg border p-4'
      onSubmit={(event) => {
        event.preventDefault()
        if (!degraded) return
        mutate.mutate({
          suffix: 'message-schedule',
          method: 'PUT',
          body: {
            enabled,
            timezone,
            model: model || models[0]?.id || '',
            effort,
            interval_minutes: interval,
            prompt,
            windows,
          },
        })
      }}
    >
      <div className='flex items-center justify-between gap-3'>
        <h3 className='text-sm font-semibold'>定时会话</h3>
        <label className='flex items-center gap-2 text-sm'>
          <input
            type='checkbox'
            checked={degraded && enabled}
            disabled={!degraded || mutate.isPending}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          启用
        </label>
      </div>
      {!degraded ? (
        <p className='text-xs text-muted-foreground'>
          定时会话仅在降智冷却期间启用。
        </p>
      ) : null}
      <fieldset
        disabled={!degraded || !enabled || mutate.isPending}
        className='space-y-3 disabled:opacity-60'
      >
        <div className='grid grid-cols-[minmax(0,1fr)_auto] gap-2'>
          <label className='grid gap-1 text-xs'>
            时区
            <Input
              value={timezone}
              onChange={(event) => setTimezone(event.target.value)}
            />
          </label>
          <label className='grid gap-1 text-xs'>
            间隔（分钟）
            <Input
              type='number'
              min={1}
              max={1440}
              value={interval}
              onChange={(event) => setInterval(Number(event.target.value))}
            />
          </label>
        </div>
        {windows.map((window, index) => (
          <div key={index} className='flex flex-wrap items-center gap-2'>
            <Input
              className='w-auto'
              type='time'
              aria-label={`时段 ${index + 1} 开始`}
              required
              value={window.start}
              onChange={(event) =>
                setWindows(
                  windows.map((item, i) =>
                    i === index ? { ...item, start: event.target.value } : item
                  )
                )
              }
            />
            <span className='text-xs'>至</span>
            <Input
              className='w-auto'
              type='time'
              aria-label={`时段 ${index + 1} 结束`}
              required
              value={window.end}
              onChange={(event) =>
                setWindows(
                  windows.map((item, i) =>
                    i === index ? { ...item, end: event.target.value } : item
                  )
                )
              }
            />
            <Button
              type='button'
              variant='ghost'
              size='sm'
              disabled={windows.length <= 1}
              onClick={() => setWindows(windows.filter((_, i) => i !== index))}
            >
              移除
            </Button>
          </div>
        ))}
        <Button
          type='button'
          variant='outline'
          size='sm'
          disabled={windows.length >= 48}
          onClick={() =>
            setWindows([...windows, { start: '18:00', end: '19:00' }])
          }
        >
          添加时段
        </Button>
        <div className='grid grid-cols-[minmax(0,1fr)_auto] gap-2'>
          <label className='grid gap-1 text-xs'>
            模型
            <select
              className={selectStyle}
              value={model || models[0]?.id || ''}
              onChange={(event) => setModel(event.target.value)}
              required
            >
              {!models.length && <option value=''>等待上游模型列表</option>}
              {models.map(({ id }) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label className='grid gap-1 text-xs'>
            思考强度
            <select
              className={selectStyle}
              value={effort}
              onChange={(event) => setEffort(event.target.value)}
            >
              {['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(
                (value) => (
                  <option key={value}>{value}</option>
                )
              )}
            </select>
          </label>
        </div>
        <label className='grid gap-1 text-xs'>
          消息
          <Textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
          />
        </label>
      </fieldset>
      <Button size='sm' disabled={!degraded || mutate.isPending}>
        保存定时会话
      </Button>
    </form>
  )
}

export function AccountCooldownControls({ vm }: { vm: Vm }) {
  const [reason, setReason] = useState('manual')
  const now = useNow(60_000)
  const qc = useQueryClient()
  const change = useMutation({
    mutationFn: async (restore: boolean | 'maintenance' | 'resume') => {
      if (restore === true) return clearVmRestriction(vm)
      await api('/api/panel/vms/' + encodeURIComponent(vm.id) + '/cooldown', {
        method: 'POST',
        body: JSON.stringify({ reason: restore || reason }),
      })
    },
    onSuccess: async (warning, restore) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey }),
        qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: ['panel', 'account-capacity'] }),
      ])
      if (warning) toast.warning(warning)
      else toast.success(restore === 'resume' ? '已退出维护' : restore === 'maintenance' ? '已进入维护' : restore ? '已恢复账号状态' : '已进入冷却')
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const tone = accountCooldownTone(vm, now)
  const until = tone?.cls === 'protection' ? residentProtectionUntil(vm, now) : residentCooldownUntil(vm, now)
  const health = vm.account_health
  const nextTestAt =
    health?.status === 'degraded' ? Date.parse(health.next_test_at || '') : NaN
  const deadline =
    until === Infinity
      ? '永久'
      : until > now
        ? '至 ' + new Date(until).toLocaleString()
        : null
  return (
    <section className='grid items-center gap-3 rounded-lg border px-3 py-2.5 xl:grid-cols-[minmax(0,1fr)_auto]'>
      <div className='space-y-1'>
        <h3 className='text-sm font-semibold'>冷却与客户端同步</h3>
        <p className='text-xs text-muted-foreground'>
          {tone ? <StatusMark tone={tone} variant='pill' /> : restrictionTitle(vm) || '无冷却'}
          {deadline && tone?.text !== '降智冷却' ? ' · ' + deadline : ''}
          {Number.isFinite(nextTestAt)
            ? ` · 计划复测 ${new Date(nextTestAt).toLocaleString()}`
            : ''}
        </p>
        <p className='text-xs text-muted-foreground'>
          {vm.client_account?.plan || vm.plan_type || '套餐待同步'} · 额度快照{' '}
          {vm.client_account?.quota_observed_at
            ? new Date(vm.client_account.quota_observed_at).toLocaleString()
            : '待同步'}
        </p>
      </div>
      <div className='flex flex-wrap items-center gap-2'>
        <Button size='sm' variant='outline' disabled={change.isPending}
          onClick={() => change.mutate(vm.maintenance ? 'resume' : 'maintenance')}>
          {vm.maintenance ? '退出维护' : '进入维护'}
        </Button>
        <select
          aria-label='冷却类型'
          className={selectStyle}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          disabled={change.isPending}
        >
          {(['manual', 'degraded'] as const).map((key) => (
            <option key={key} value={key}>
              {reasons[key]}
            </option>
          ))}
        </select>
        <Button
          size='sm'
          variant='outline'
          disabled={change.isPending}
          onClick={() => change.mutate(false)}
        >
          进入冷却
        </Button>
        <Button
          size='sm'
          variant='outline'
          disabled={change.isPending || !restrictionTitle(vm)}
          onClick={() => change.mutate(true)}
        >
          恢复状态
        </Button>
      </div>
    </section>
  )
}
