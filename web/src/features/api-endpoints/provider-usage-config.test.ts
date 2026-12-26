import { describe, it, expect } from 'vitest'
import {
  usageQueryDraft,
  usageQueryPayload,
  providerWebsite,
} from './provider-usage-config'

describe('provider details', () => {
  it('edits query credentials without echoing masks and preserves explicit clearing', () => {
    const draft = usageQueryDraft({
      enabled: true,
      template: 'newapi',
      has_api_key: true,
      user_id: '123',
    })
    expect(draft.api_key).toBe('')
    expect(usageQueryPayload(draft)).not.toHaveProperty('has_api_key')
    expect(usageQueryPayload({ ...draft, api_key: null }).api_key).toBeNull()
    expect(usageQueryPayload(draft).user_id).toBe('123')
  })
  it('only renders safe website links from existing records', () => {
    expect(providerWebsite('https://example.invalid/pricing')).toBe(
      'https://example.invalid/pricing'
    )
    for (const value of [
      '',
      'javascript:alert(1)',
      'https://user:secret@example.invalid',
    ])
      expect(providerWebsite(value)).toBeUndefined()
  })
})
