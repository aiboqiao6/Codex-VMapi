import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DockerBrowserPanel } from './docker-browser-panel'

vi.mock('@novnc/novnc', () => ({ default: vi.fn() }))

function render(vm: Partial<Vm> = {}, state: Record<string, unknown> = {}) {
  const id = 'vm-fixture'
  const client = new QueryClient()
  client.setQueryData(['docker-browser', id, `/api/panel/vms/${id}/browser/`], {
    ready: true,
    browser_open: false,
    ...state,
  })
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DockerBrowserPanel vm={{ id, status: 'stopped', ...vm }} />
    </QueryClientProvider>
  )
  client.clear()
  return html
}

describe('Docker browser login', () => {
  it.each(['running', 'stopped'])('offers one official login button while %s', (status) => {
    const html = render({ status, has_token: true })
    expect(html).toMatch(/<button(?![^>]* disabled="")[^>]*><span[^>]*>登录 Codex<\/span><\/button>/)
    expect(html).not.toContain('生成登录链接')
    expect(html).not.toContain('设备码授权')
  })

  it('allows login to prepare an environment that is not yet ready', () => {
    expect(render({}, { ready: false })).toContain('登录 Codex')
  })

  it('offers cancellation and keeps official authorization material inside Docker', () => {
    const html = render({}, {
      official_login: { status: 'pending' },
      login: { auth_url: 'https://auth.openai.com/codex/device', user_code: 'TEST-CODE' },
    })
    expect(html).toContain('等待官方登录')
    expect(html).toContain('取消登录')
    expect(html).not.toContain('auth.openai.com')
    expect(html).not.toContain('TEST-CODE')
  })
})
