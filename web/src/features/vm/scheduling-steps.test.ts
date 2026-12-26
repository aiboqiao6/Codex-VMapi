import { describe, expect, it } from 'vitest'
import { concurrencySteps } from './scheduling-steps'

describe('per-account concurrency choices', () => {
  it('offers unlimited only for the Claude scheduler that supports it', () => {
    expect(concurrencySteps(false).some(([value]) => value === 0)).toBe(true)
    expect(concurrencySteps(true).every(([value]) => value >= 1)).toBe(true)
  })
})
