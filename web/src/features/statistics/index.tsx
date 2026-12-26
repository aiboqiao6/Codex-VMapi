import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { VIEW_DESCRIPTIONS, VIEW_TITLES } from '@/config/nav'
import type { LeaderboardScope, StatsDimension } from '@/types/panel-statistics'
import { Activity, Clock, TrendingUp } from 'lucide-react'
import { formatDuration } from '@/lib/usage-format'
import { cn } from '@/lib/utils'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { meQueryOptions } from '@/features/auth/queries'
import { BentoGrid } from './bento'
import { LeaderboardCard } from './leaderboard-card'
import { LeaderboardSection } from './leaderboard-section'
import { LiveSessionsPanel } from './live-sessions-panel'
import { BentoMetricCard } from './metric-card'
import { usageOverviewQueryOptions } from './queries'
import { StatisticsChartCard } from './statistics-chart-card'
import { browserTimeZone, percentChange } from './stats-format'

const ADMIN_DIMENSIONS: StatsDimension[] = ['source', 'model', 'key', 'user']
// user 角色只能看本人数据，后端对 user / vm 维度回 400。
const USER_DIMENSIONS: StatsDimension[] = ['key', 'model']

const ADMIN_CARDS: { scope: LeaderboardScope; title: string }[] = [
  { scope: 'user', title: '用户排行' },
  { scope: 'source', title: '账号与上游排行' },
  { scope: 'model', title: '模型排行' },
]
const USER_CARDS: { scope: LeaderboardScope; title: string }[] = [
  { scope: 'key', title: '密钥排行' },
  { scope: 'model', title: '模型排行' },
]
const CARD_ACCENTS = ['primary', 'purple', 'blue'] as const

export function StatisticsPage() {
  const me = useQuery(meQueryOptions())
  return (
    <PageHeader
      title={VIEW_TITLES.statistics}
      description={VIEW_DESCRIPTIONS.statistics}
    >
      <QueryGate loading={me.isLoading} error={me.error}>
        <StatisticsDashboard isUser={me.data?.role === 'user'} />
      </QueryGate>
    </PageHeader>
  )
}

function StatisticsDashboard({ isUser }: { isUser: boolean }) {
  const [tz] = useState(browserTimeZone)
  const dimensions = isUser ? USER_DIMENSIONS : ADMIN_DIMENSIONS
  const cards = isUser ? USER_CARDS : ADMIN_CARDS
  const boardScopes = cards.map((card) => card.scope)
  const [boardScope, setBoardScope] = useState<LeaderboardScope>(boardScopes[0])
  const boardRef = useRef<HTMLDivElement>(null)
  const overviewQuery = useQuery(usageOverviewQueryOptions(tz))
  const overview = overviewQuery.data

  const openBoard = (scope: LeaderboardScope) => {
    setBoardScope(scope)
    boardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const vsYesterday = (value: number | null) =>
    value == null ? undefined : [{ value, label: '较昨日同期' }]
  const durationChange = percentChange(
    overview?.todayAvgDurationMs,
    overview?.yesterdayAvgDurationMs
  )

  return (
    <div className='space-y-6'>
      <BentoGrid>
        <BentoMetricCard
          title='活跃 Session'
          value={overview?.activeSessions ?? null}
          formatter={(v) => Math.round(v).toLocaleString()}
          icon={Activity}
          accentColor='emerald'
          className='min-h-[120px]'
          comparisons={
            overview && [
              { value: overview.rpm, label: 'RPM', isPercentage: false },
            ]
          }
        />
        <BentoMetricCard
          title='今日请求'
          value={overview?.todayRequests ?? null}
          formatter={(v) => Math.round(v).toLocaleString()}
          icon={TrendingUp}
          accentColor='blue'
          className='min-h-[120px]'
          comparisons={vsYesterday(
            percentChange(overview?.todayRequests, overview?.yesterdayRequests)
          )}
        />

        <BentoMetricCard
          title='平均响应时间'
          value={overview?.todayAvgDurationMs ?? null}
          formatter={(v) => formatDuration(Math.round(v))}
          icon={Clock}
          accentColor='purple'
          className='min-h-[120px]'
          // 响应时间变短是好事：取反让下降显示为绿色上箭头（与 hub 一致）。
          comparisons={vsYesterday(
            durationChange == null ? null : -durationChange
          )}
        />
      </BentoGrid>
      {overviewQuery.isError && !overview && (
        <p role='alert' className='text-sm text-destructive'>
          概要加载失败
          <button
            type='button'
            className='ms-2 font-medium text-primary underline'
            onClick={() => void overviewQuery.refetch()}
          >
            重试
          </button>
        </p>
      )}

      <StatisticsChartCard dimensions={dimensions} tz={tz} />

      <div
        className={cn(
          'grid grid-cols-1 gap-6 sm:grid-cols-2',
          isUser
            ? 'lg:grid-cols-[1fr_1fr_280px]'
            : 'lg:grid-cols-[1fr_1fr_1fr_280px]'
        )}
      >
        {cards.map((card, index) => (
          <LeaderboardCard
            key={card.scope}
            title={card.title}
            scope={card.scope}
            tz={tz}
            accentColor={CARD_ACCENTS[index]}
            onViewAll={() => openBoard(card.scope)}
          />
        ))}
        <LiveSessionsPanel className='min-h-[280px]' />
      </div>

      <div ref={boardRef} className='scroll-mt-20'>
        <LeaderboardSection
          scopes={boardScopes}
          tz={tz}
          scope={boardScope}
          onScopeChange={setBoardScope}
        />
      </div>
    </div>
  )
}
