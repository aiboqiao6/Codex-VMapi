import { describe, expect, it } from 'vitest'
import { matchesAllowedModel, toggleAllowedModel } from './allowed-models'

describe('GPT account allowlist', () => {
  it('matches a dated snapshot without accepting a different model', () => {
    expect(matchesAllowedModel('gpt-5.4-20260305', 'gpt-5.4')).toBe(true)
    expect(matchesAllowedModel('gpt-5.5', 'gpt-5.4')).toBe(false)
  })

  it('toggles only the selected model without mutating the original list', () => {
    const saved = ['gpt-5.4', 'gpt-5.5']
    expect(toggleAllowedModel(saved, 'gpt-5.4', false)).toEqual(['gpt-5.5'])
    expect(toggleAllowedModel(saved, 'gpt-5.4', true)).toEqual(saved)
    expect(saved).toEqual(['gpt-5.4', 'gpt-5.5'])
  })
})
