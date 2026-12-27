import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { QuotaProtectionPane } from './quota-protection-pane'
import { protectionNumbers, protectionSwitches } from './protection-values'

function render(enabled: boolean) {
  const quota = {
    ...Object.fromEntries(protectionSwitches.map((key) => [key, enabled])),
    ...Object.fromEntries(Object.keys(protectionNumbers).map((key) => [key, 5])),
    limit_5h: 0.95,
    limit_7d: 1,
    near_limit_points: enabled ? 5 : 0,
  }
  return renderToStaticMarkup(
    <QuotaProtectionPane quota={quota} disabled={false} onChange={() => {}} />
  )
}

it('renders policy inputs and hides dependent values when disabled', () => {
  const on = render(true)
  expect(on).toContain('90%')
  expect(on).toContain('临近上限并发数')
  for (const [label] of Object.values(protectionNumbers)) expect(on).toContain(label)
  const off = render(false)
  for (const label of ['登录保护时长', '重置后冷却时长', '额外点数有效期', '临近上限并发数'])
    expect(off).not.toContain(label)
  expect(off).toContain('429 最短冷却时长')
})
