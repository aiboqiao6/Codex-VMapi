import { queryOptions } from '@tanstack/react-query'
import type { ApiEndpointsPayload } from '@/types/panel-api-endpoints'
import { api } from '@/lib/api'

export function apiEndpointsQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'api-endpoints'] as const,
    queryFn: () => api<ApiEndpointsPayload>('/api/panel/api-endpoints'),
    refetchInterval: (query) => {
      const seconds = query.state.data?.refresh_interval_seconds ?? 5
      return seconds > 0 ? seconds * 1000 : false
    },
  })
}
