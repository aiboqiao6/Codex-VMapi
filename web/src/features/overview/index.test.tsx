import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { OverviewPage } from './index'

const useQuery = vi.hoisted(() => vi.fn())
beforeEach(() => {
  useQuery.mockReset().mockReturnValue({ data: { role: 'admin', vms: [] } })
})
vi.mock('@tanstack/react-query', () => ({
  useQuery,
  queryOptions: (options: unknown) => options,
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}))

it('shows account and traffic KPIs without the upstream KPI', () => {
  const html = renderToStaticMarkup(<OverviewPage />)
  expect(html).toContain('可调度 OAuth')
  expect(html).toContain('近 1 小时请求')
  expect(html).toContain('近 1 小时错误')
  expect(html).not.toContain('启用上游')
})

it('shows cache migration and replay separately from actual prompt hits', async () => {
  const { TrafficOps } = await import('./traffic-ops')
  const html = renderToStaticMarkup(
    <TrafficOps
      ops={{
        cache_routing: {
          samples: 14,
          reused: 8,
          moves: 1,
          borrowed: 1,
          consecutive: 0,
          cold: 3,
          waited: 4,
          bridge_samples: 9,
          rebuilds: 1,
          replay_tokens: 123,
          compact_tokens: 78,
          reasons: { quota_exhausted: 1 },
          threads: { history: 1 },
        },
      }}
    />
  )
  expect(html).toContain('80.0%')
  expect(html).toContain('额度触限')
  expect(html).toContain('历史变化')
  expect(html).toContain('123')
  expect(html).not.toContain('quota_exhausted')
})

it('counts both cache fields exactly once in the server one-hour window', () => {
  const ops = {
    requests: 7,
    input_tokens: 20,
    output_tokens: 8,
    cache_read_tokens: 400,
    cache_creation_tokens: 12,
    prompt_tokens: 432,
  }
  useQuery.mockReturnValueOnce({ data: { vms: [], ops } })
  useQuery.mockReturnValueOnce({
    data: { window: { requests: 8, input_tokens: 999 } },
  })
  const html = renderToStaticMarkup(<OverviewPage />)
  expect(html).toContain('Token 440')
  expect(html).not.toContain('Token 999')
})

it('includes cache tokens when only the log query is available', () => {
  useQuery.mockReturnValueOnce({ data: { vms: [] } })
  useQuery.mockReturnValueOnce({
    data: { window: { requests: 2, cache_read_tokens: 450, output_tokens: 5 } },
  })
  expect(renderToStaticMarkup(<OverviewPage />)).toContain('Token 455')
})

it('distinguishes unavailable statistics from a real empty window', () => {
  const missing = renderToStaticMarkup(<OverviewPage />)
  expect(missing).not.toContain('Token 0')
  expect(missing).not.toContain('该窗口无错误')
  useQuery.mockReturnValueOnce({ data: { vms: [], ops: { requests: 0 } } })
  expect(renderToStaticMarkup(<OverviewPage />)).toContain('Token 0')
})

it('keeps the last snapshot visible on transient refresh errors', () => {
  useQuery.mockReturnValueOnce({
    data: { vms: [], ops: { requests: 5, input_tokens: 77 } },
    error: new Error('offline'),
    isError: true,
  })
  const html = renderToStaticMarkup(<OverviewPage />)
  expect(html).toContain('Token 77')
  expect(html).toContain('上次')
})

it.each([401, 403])('hides previous data on access error %s', (status) => {
  useQuery.mockReturnValueOnce({
    data: { vms: [], ops: { requests: 5, input_tokens: 77 } },
    error: new ApiError('forbidden', status),
    isError: true,
  })
  expect(renderToStaticMarkup(<OverviewPage />)).not.toContain('Token 77')
})

it('does not report zero tokens for requests with missing usage', () => {
  useQuery.mockReturnValueOnce({ data: { vms: [], ops: { requests: 2 } } })
  expect(renderToStaticMarkup(<OverviewPage />)).toContain('Token —')
})

it('uses fresh log totals when the dashboard snapshot is stale', () => {
  useQuery.mockReturnValueOnce({
    data: { vms: [], ops: { requests: 5, input_tokens: 77 } },
    error: new Error('offline'),
    isError: true,
  })
  useQuery.mockReturnValueOnce({
    data: {
      window: {
        requests: 568,
        input_tokens: 2819074,
        output_tokens: 198568,
        cache_read_tokens: 66215107,
        cache_creation_tokens: 0,
      },
    },
  })
  expect(renderToStaticMarkup(<OverviewPage />)).toContain('Token 69,232,749')
})
