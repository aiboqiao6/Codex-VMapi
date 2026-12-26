import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { FastSwitch, RushStatus } from './codex-dispatch'

function render(vm: Vm, role = 'admin') {
  const client = new QueryClient()
  client.setQueryData(['panel', 'me'], { role })
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <FastSwitch vm={vm} />
      <RushStatus vm={vm} />
    </QueryClientProvider>
  )
  client.clear()
  return html
}

it('shows a Fast switch and a violet rush marker, not a model editor', () => {
  const vm: Vm = {
    id: 'vm-demo',
    codex_backend: 'official_native',
    codex_dispatch: { rush: true, fast: true },
  }
  const html = render(vm)
  expect(html).toContain('aria-checked="true"')
  expect(html).toContain('Fast')
  expect(html).toContain('速刷')
  expect(html).toContain('violet')
  expect(html).not.toContain('select')
  expect(render(vm, 'user')).not.toContain('role="switch"')
  expect(
    render({ ...vm, codex_dispatch: { rush: false, fast: false } })
  ).not.toContain('速刷')
})
