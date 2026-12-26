import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { VIEW_DESCRIPTIONS, VIEW_TITLES } from '@/config/nav'
import type { OpsWindow } from '@/types/panel-overview'
import { Activity, ShieldCheck, TriangleAlert } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { opsSince } from '@/lib/ops-window'
import { accountUsable } from '@/lib/vm-status'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { logStatsQueryOptions } from '@/features/logs/queries'
import { ErrorCollectionSummary } from './error-collection-summary'
import { HostColumn } from './host-column'
import { KpiCard } from './kpi-card'
import { OverviewSkeleton } from './overview-skeleton'
import { PoolQuota } from './pool-quota'
import { dashboardQueryOptions } from './queries'
import { TrafficOps } from './traffic-ops'

function validWindow(ops?: OpsWindow) {
  return !ops?.error && Number.isFinite(ops?.requests) ? ops : undefined
}

function tokenHint(ops?: OpsWindow) {
  if (!ops) return 'Token —'
  // Migration 037 separates cache reads and writes from uncached input.
  const counts = [
    ops.input_tokens,
    ops.output_tokens,
    ops.cache_read_tokens,
    ops.cache_creation_tokens,
  ].filter((n): n is number => n != null)
  if (
    (ops.requests && !counts.length) ||
    counts.some((n) => !Number.isFinite(n) || n < 0)
  )
    return 'Token —'
  const total = counts.reduce((sum, n) => sum + n, 0)
  return 'Token ' + total.toLocaleString('zh-CN') + '（含缓存）'
}

export function OverviewPage() {
  const dash = useQuery(dashboardQueryOptions(15000))
  const stats = useQuery(logStatsQueryOptions(opsSince('1h'), 15000))
  const vms = dash.data?.vms || []
  const available = vms.filter((vm) => vm.has_token && accountUsable(vm)).length
  const oauth = vms.filter((vm) => vm.has_token).length
  const guarded = vms.filter(
    (vm) => vm.account_health && vm.account_health.status !== 'healthy'
  ).length
  // The dashboard uses the server clock. The log query rounds to a minute.
  const primary = validWindow(dash.data?.ops)
  const fallback = validWindow(stats.data?.window)
  const ops =
    dash.isError && !stats.isError
      ? (fallback ?? primary)
      : (primary ?? fallback)
  const accessError = [dash.error, stats.error].find(
    (error) =>
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403)
  )
  return (
    <PageHeader
      title={VIEW_TITLES.overview}
      description={VIEW_DESCRIPTIONS.overview}
      extra={
        <Button asChild variant='outline'>
          <Link to='/vm'>管理账号与上游</Link>
        </Button>
      }
    >
      <QueryGate
        loading={dash.isLoading}
        error={accessError ?? (dash.data ? null : dash.error)}
        skeleton={<OverviewSkeleton />}
      >
        <div className='space-y-4'>
          <div className='grid grid-cols-1 gap-3 sm:grid-cols-3'>
            <KpiCard
              icon={ShieldCheck}
              label='可调度 OAuth'
              value={available + ' / ' + oauth}
              hint={guarded + ' 个账号处于隔离或待复查'}
            />
            <KpiCard
              icon={Activity}
              label='近 1 小时请求'
              value={ops?.requests?.toLocaleString('zh-CN') ?? '—'}
              hint={tokenHint(ops)}
            />
            <KpiCard
              icon={TriangleAlert}
              label='近 1 小时错误'
              value={ops?.errors?.toLocaleString('zh-CN') ?? '—'}
              hint={
                ops?.error_rate != null
                  ? '错误率 ' + (ops.error_rate * 100).toFixed(1) + '%'
                  : '等待请求记录'
              }
            />
          </div>
          {dash.isError || stats.isError ? (
            <p role='alert' className='text-sm text-destructive'>
              {dash.isError
                ? '总览刷新失败，部分数据仍为上次刷新结果。'
                : '日志统计刷新失败，部分数据可能已过期。'}
            </p>
          ) : null}
          <Card>
            <CardContent className='flex flex-wrap items-center justify-between gap-4 pt-6'>
              <div className='space-y-1'>
                <h3 className='font-medium'>运行环境</h3>
                <p className='text-sm text-muted-foreground'>
                  {vms.filter((vm) => vm.status === 'running').length}{' '}
                  个运行中容器 · {vms.filter((vm) => !vm.has_token).length}{' '}
                  个空容器
                </p>
              </div>
              <HostColumn host={dash.data?.host} />
            </CardContent>
          </Card>
          <PoolQuota vms={vms} />
          {ops ? (
            <>
              <TrafficOps ops={ops} showModels />
              <ErrorCollectionSummary
                collection={ops.error_collection}
                serverMuted={stats.data?.muted_error_classes}
              />
            </>
          ) : (
            <p role='status' className='text-sm text-muted-foreground'>
              {stats.isLoading
                ? '正在加载流量统计…'
                : '近 1 小时统计暂不可用。'}
            </p>
          )}
        </div>
      </QueryGate>
    </PageHeader>
  )
}
