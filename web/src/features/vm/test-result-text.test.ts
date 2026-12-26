import { describe, expect, it } from 'vitest'
import { testResultCharacters, testResultText } from './test-result-text'

const result = { ok: true, duration_ms: 1, log: [] }
describe('test response character count', () => {
  it('counts the complete Unicode reply including HTML instead of the preview', () => {
    const text = '<svg>中文😀</svg>'.repeat(1000)
    expect(testResultCharacters({ ...result, text })).toBe(
      Array.from(text).length
    )
  })
  it('supports legacy content logs and empty results', () => {
    expect(
      testResultText({
        ...result,
        log: [{ at: '', level: 'content', message: '中文😀' }],
      })
    ).toBe('中文😀')
    expect(
      testResultCharacters({
        ...result,
        log: [{ at: '', level: 'content', message: '中文😀' }],
      })
    ).toBe(3)
    expect(testResultCharacters(null)).toBe(0)
  })
})
