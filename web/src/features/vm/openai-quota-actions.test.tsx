import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect, vi } from 'vitest'
import { OpenaiQuotaActions } from './openai-quota-actions'

vi.mock('./vm-perms', () => ({ useVmPerms: () => ({ credential: true }) }))

describe('reset credit count', () => {
  it.each([
    [true, 3, '重置券（3 张）'],
    [false, 0, '使用重置券（0 张）'],
    [true, undefined, '重置券（待同步）'],
  ] as const)('shows the current count or its sync status', (compact, available, label) => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <OpenaiQuotaActions compact={compact} vm={{
          id: 'vm-test', status: 'running', has_token: true,
          reset_credits: available == null ? null : { available_count: available },
        }} />
      </QueryClientProvider>
    )
    expect(html).toContain(label)
  })
})
