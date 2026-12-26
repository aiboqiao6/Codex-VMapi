import { isCancelledError, QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import {
  activeSessionsQueryOptions,
  leaderboardQueryOptions,
  statisticsQueryOptions,
  usageOverviewQueryOptions,
} from './queries'

vi.mock('@/lib/api', () => ({
  api: vi.fn(
    (_path: string, options?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = options?.signal
        signal?.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        })
      })
  ),
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(api).mockClear()
})

describe('statistics requests', () => {
  it('ends a hanging request for each section and cancels a query when it is left', async () => {
    const deadline = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    const client = new QueryClient()
    const chart = statisticsQueryOptions('today', 'model', 'UTC')
    const all = Promise.allSettled([
      client.fetchQuery(chart),
      client.fetchQuery(leaderboardQueryOptions('today', 'model', 3, 'UTC')),
      client.fetchQuery(usageOverviewQueryOptions('UTC')),
      client.fetchQuery(activeSessionsQueryOptions()),
    ])
    const requests = vi.mocked(api).mock.calls
    expect(requests.length).toBe(4)
    expect(requests.every(([, options]) => options?.signal)).toBe(true)
    await client.cancelQueries({ queryKey: chart.queryKey })
    expect(requests[0][1]?.signal?.aborted).toBe(true)
    deadline.abort(new DOMException('deadline', 'TimeoutError'))
    const outcomes = await all
    const first = outcomes[0]
    expect(first.status === 'rejected' && isCancelledError(first.reason)).toBe(
      true
    )
    expect(outcomes.slice(1)).toEqual(
      Array.from({ length: 3 }, () => ({
        status: 'rejected',
        reason: expect.objectContaining({ message: '统计请求超时，请重试' }),
      }))
    )
    client.clear()
  })
})
