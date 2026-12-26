import { keepPreviousData, queryOptions } from '@tanstack/react-query'
import type {
  LeaderboardData,
  LeaderboardScope,
  StatisticsData,
  StatsDimension,
  StatsRange,
} from '@/types/panel-statistics'
import type {
  ActiveSessionsData,
  UsageLogsOverview,
} from '@/types/panel-usage-logs'
import { api } from '@/lib/api'

const STATS_KEY = ['panel', 'statistics'] as const

const REPORT_QUERY_DEFAULTS = {
  retry: false,
  refetchOnWindowFocus: false,
} as const

async function requestReport<T>(path: string, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(12_000)
  try {
    return await api<T>(path, { signal: AbortSignal.any([signal, timeout]) })
  } catch (error) {
    if (timeout.aborted && !signal.aborted)
      throw new Error('统计请求超时，请重试')
    throw error
  }
}

export function usageOverviewQueryOptions(tz: string) {
  return queryOptions({
    queryKey: ['panel', 'usage-logs-overview', tz] as const,
    queryFn: ({ signal }) =>
      requestReport<UsageLogsOverview>(
        `/api/panel/usage-logs/overview?tz=${encodeURIComponent(tz)}`,
        signal
      ),
    refetchInterval: 15_000,
    staleTime: 10_000,
    ...REPORT_QUERY_DEFAULTS,
  })
}

export function statisticsQueryOptions(
  range: StatsRange,
  dimension: StatsDimension,
  tz: string
) {
  return queryOptions({
    queryKey: [...STATS_KEY, 'chart', range, dimension, tz] as const,
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams({ range, dimension, tz })
      return requestReport<StatisticsData>(
        `/api/panel/statistics?${qs.toString()}`,
        signal
      )
    },
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    refetchInterval: 5000,
    ...REPORT_QUERY_DEFAULTS,
  })
}

export function leaderboardQueryOptions(
  range: StatsRange,
  scope: LeaderboardScope,
  limit: number,
  tz: string
) {
  return queryOptions({
    queryKey: [...STATS_KEY, 'leaderboard', range, scope, limit, tz] as const,
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams({
        range,
        scope,
        limit: String(limit),
        tz,
      })
      return requestReport<LeaderboardData>(
        `/api/panel/statistics/leaderboard?${qs.toString()}`,
        signal
      )
    },
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    ...REPORT_QUERY_DEFAULTS,
  })
}

export function activeSessionsQueryOptions(minutes = 5, limit = 12) {
  return queryOptions({
    queryKey: ['panel', 'usage-logs-active-sessions', minutes, limit] as const,
    queryFn: ({ signal }) =>
      requestReport<ActiveSessionsData>(
        `/api/panel/usage-logs/active-sessions?minutes=${minutes}&limit=${limit}`,
        signal
      ),
    refetchInterval: 5000,
    ...REPORT_QUERY_DEFAULTS,
  })
}
