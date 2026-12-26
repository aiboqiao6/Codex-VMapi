import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BpsAccountPanel } from './bps-account-panel'

function render(data: Record<string, unknown>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['panel', 'bps', 'vm-fixture'], data)
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <BpsAccountPanel
        vm={{ id: 'vm-fixture', platform: 'openai', family: 'codex' }}
      />
    </QueryClientProvider>
  )
  client.clear()
  return html
}

describe('independent BPS account switch', () => {
  it('defaults off and requires independent credentials before enabling', () => {
    const html = render({
      enabled: false,
      supported: true,
      credential_ready: false,
    })
    expect(html).toMatch(
      /role="switch"[^>]*aria-checked="false"[^>]*disabled=""/
    )
    expect(html).toContain('尚无有效 BPS 凭据')
    expect(html).toContain('导入独立 BPS OAuth JSON')
  })
  it('always permits disabling an enabled account even after credentials expire', () => {
    const html = render({
      enabled: true,
      supported: false,
      credential_ready: false,
    })
    expect(html).toMatch(/role="switch"[^>]*aria-checked="true"/)
    expect(html.match(/<button[^>]*role="switch"[^>]*>/)?.[0]).not.toContain(
      ' disabled=""'
    )
  })
  it('renders independent device authorization without auto-opening a browser', () => {
    const html = render({
      enabled: false,
      supported: true,
      credential_ready: false,
      runtime: {
        login: {
          id: 'fake-login',
          status: 'pending',
          url: 'https://example.invalid/device',
          code: 'TEST-CODE',
        },
      },
    })
    expect(html).toContain('https://example.invalid/device')
    expect(html).toContain('TEST-CODE')
    expect(html).toContain('在上方 Docker 浏览器中打开')
    expect(html).toContain('取消 BPS 授权')
    expect(html).not.toContain('target="_blank"')
  })
})
