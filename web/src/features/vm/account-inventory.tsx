import { useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { TestModelsPayload, Vm } from '@/types/panel-vm'
import { Download, Plus, RefreshCw, Server } from 'lucide-react'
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
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { ImportContent } from '@/features/import'
import { AccountContainers } from './account-containers'
import {
  accountEntries,
  filterAccounts,
  type AccountKind,
} from './account-inventory-model'
import { BatchAccountTest } from './batch-account-test'
import { VmListSkeleton } from './list-skeleton'

const capacityAmountFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
})

export function AccountInventory({
  vms,
  accounts,
  loading,
  error,
  admin,
  canCreate,
  credential,
  onCreate,
  children,
}: {
  vms: Vm[]
  accounts?: UsageAccountRow[]
  loading: boolean
  error: Error | null
  admin: boolean
  canCreate: boolean
  credential: boolean
  onCreate: () => void
  children: ReactNode
}) {
  const qc = useQueryClient()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<AccountKind>('all')
  const [onboard, setOnboard] = useState<'onboard' | 'package' | null>(null)
  const entries = accountEntries(
    vms.filter((vm) => vm.platform === 'openai' || vm.family === 'codex'),
    []
  )
  const visible = filterAccounts(entries, query, kind)
  type Capacity = {
    at: number
    recommended: number
    trial_concurrency?: number | null
    eligible_accounts: number
    estimated_accounts: number
    available_usd: number | null
    estimate_status:
      'estimated' | 'partial' | 'insufficient_data' | 'unavailable'
  }
  const [model, setModel] = useState(() => {
    try {
      return localStorage.getItem('account-capacity-model') || ''
    } catch {
      return ''
    }
  })
  const models = useQuery({
    queryKey: ['panel', 'batch-test-models'],
    queryFn: () =>
      api<TestModelsPayload>('/api/panel/test-models?platform=openai'),
    staleTime: 60_000,
  })
  const modelOptions = models.data?.items || models.data?.models || []
  const path = '/api/panel/vms/capacity?model=' + encodeURIComponent(model)
  const capacityKey = ['panel', 'account-capacity', model]
  const capacity = useQuery({
    queryKey: capacityKey,
    queryFn: () => api<Capacity>(path),
    refetchInterval: 60_000,
  })
  const refreshCapacity = useMutation({
    mutationFn: ({ url }: { url: string; model: string }) =>
      api<Capacity>(url + '&refresh=1'),
    onSuccess: (value, request) =>
      qc.setQueryData(['panel', 'account-capacity', request.model], value),
    onError: (e: Error) => toast.error(e.message),
  })
  const advice = capacity.data
  const subtitle =
    advice?.estimate_status === 'insufficient_data'
      ? '样本不足，建议从 1 路试跑'
      : advice?.estimate_status === 'partial'
        ? '按有样本的账号估算'
        : advice?.estimate_status === 'unavailable'
          ? '当前没有可调度的账号'
          : '按历史请求成本和额度窗口估算'
  return (
    <PageHeader
      title='账号'
      fluid
      extra={
        <>
          <div className='flex flex-wrap items-center gap-x-3 gap-y-1 text-xs'>
            <span title={subtitle} className='font-medium'>
              {advice?.estimate_status === 'insufficient_data'
                ? '试跑并发'
                : '建议持续并发'}{' '}
              <strong className='text-sm tabular-nums'>
                {advice?.trial_concurrency
                  ? '<1'
                  : (advice?.recommended ?? '—')}
              </strong>
            </span>
            {advice?.trial_concurrency ? (
              <span
                className='text-muted-foreground'
                title='按所选模型历史单次请求成本试跑'
              >
                可试跑 {advice.trial_concurrency}
              </span>
            ) : null}
            <span
              className='text-muted-foreground'
              title={
                advice?.estimated_accounts != null
                  ? `估算额度覆盖 ${advice.estimated_accounts} / ${advice.eligible_accounts} 个可用账号，按 API 价格折算`
                  : undefined
              }
            >
              {advice
                ? `可用 ${advice.eligible_accounts} · 估算额度 ${advice.available_usd == null ? '—' : capacityAmountFormatter.format(advice.available_usd)}`
                : capacity.isError
                  ? '暂时无法计算'
                  : '读取中'}
            </span>
            <select
              className='h-8 max-w-44 rounded-md border bg-background px-2'
              aria-label='并发估算模型'
              value={model}
              onChange={(event) => {
                const next = event.target.value
                setModel(next)
                try {
                  localStorage.setItem('account-capacity-model', next)
                } catch {
                  /* In-memory preference remains. */
                }
              }}
            >
              <option value=''>历史模型组合</option>
              {model && !modelOptions.some((item) => item.id === model) ? (
                <option value={model}>{model}</option>
              ) : null}
              {modelOptions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label || item.id}
                </option>
              ))}
            </select>
            <Button
              size='icon'
              className='size-8'
              variant='ghost'
              disabled={refreshCapacity.isPending}
              aria-label='刷新建议'
              title={
                advice
                  ? `更新于 ${new Date(advice.at).toLocaleTimeString()}`
                  : '刷新建议'
              }
              onClick={() => refreshCapacity.mutate({ url: path, model })}
            >
              <RefreshCw />
            </Button>
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            {admin ? (
              <BatchAccountTest
                vms={vms.filter(
                  (vm) => vm.platform === 'openai' || vm.family === 'codex'
                )}
                label='鹈鹕测试'
              />
            ) : null}
            {canCreate && credential ? (
              <Button size='sm' onClick={() => setOnboard('onboard')}>
                <Plus />
                添加账号
              </Button>
            ) : null}
            {canCreate ? (
              <Button size='sm' variant='outline' onClick={onCreate}>
                <Server />
                创建容器
              </Button>
            ) : null}
            {credential ? (
              <Button
                size='sm'
                variant='outline'
                onClick={() => setOnboard('package')}
              >
                <Download />
                导入
              </Button>
            ) : null}
          </div>
        </>
      }
    >
      <QueryGate loading={loading} error={error} skeleton={<VmListSkeleton />}>
        <AccountContainers
          entries={visible}
          accounts={accounts}
          toolbar={
            <div className='flex min-w-0 flex-1 flex-wrap items-center gap-2'>
              {(['all', 'account', 'empty'] as const).map((value) => (
                <Button
                  key={value}
                  size='sm'
                  variant={kind === value ? 'secondary' : 'ghost'}
                  aria-pressed={kind === value}
                  onClick={() => setKind(value)}
                >
                  {
                    {
                      all: '全部',
                      account: 'OAuth 账号',
                      empty: '空容器',
                    }[value]
                  }{' '}
                  {filterAccounts(entries, '', value).length}
                </Button>
              ))}
              <Input
                className='h-8 min-w-44 flex-1 sm:max-w-72'
                aria-label='搜索账号'
                placeholder='搜索名称、邮箱或账号 ID'
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button
                size='icon'
                className='size-8'
                variant='outline'
                aria-label='刷新账号列表'
                onClick={() => {
                  void qc.invalidateQueries({ queryKey: ['panel', 'vms'] })
                }}
              >
                <RefreshCw />
              </Button>
            </div>
          }
        />
      </QueryGate>
      <Dialog
        open={onboard !== null}
        onOpenChange={(open) => {
          if (!open) setOnboard(null)
        }}
      >
        <DialogContent
          fullScreen={onboard === 'onboard'}
          className={
            onboard === 'onboard'
              ? 'gap-3 p-4 sm:p-6'
              : 'max-h-[92dvh] gap-3 overflow-y-auto p-4 sm:max-w-3xl'
          }
        >
          <DialogHeader className='text-start'>
            <DialogTitle>
              {onboard === 'package' ? '导入账号' : '添加 OAuth 账号'}
            </DialogTitle>
            <DialogDescription className='sr-only'>
              创建环境、绑定代理并登录，或导入现有账号文件。
            </DialogDescription>
          </DialogHeader>
          {onboard ? (
            <ImportContent
              initialTab={onboard}
              compact={onboard === 'package'}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      {children}
    </PageHeader>
  )
}
