import { describe, it, expect } from 'vitest'
import { vmWeekOutcome } from '@/lib/vm-usage'
import { providerMetrics } from './provider-metrics'

const endpoint = {
  id: 'ep',
  api_key_entries: [
    { id: 'k1', api_key: 'masked' },
    { id: 'k2', api_key: 'masked' },
  ],
}
describe('provider usage aggregation', () => {
  it('uses only this supplier keys and shares request and ledger data without inventing a VM', () => {
    const result = providerMetrics(endpoint, [
      {
        account_id: 'k1',
        today_requests: 4,
        window_7d_success: 7,
        window_7d_errors: 1,
        window_7d_requests: 8,
        window_5h_cost: 1,
        window_5h_tokens: 100,
        total_cost: 3,
        total_tokens: 300,
      },
      {
        account_id: 'k2',
        today: { requests: 5 },
        window_7d_success: 5,
        window_7d_errors: 0,
        window_7d_requests: 5,
        window_5h_cost: 2,
        window_5h_tokens: 200,
        total_cost: 4,
        total_tokens: 400,
      },
      { account_id: 'foreign', today_requests: 999, total_tokens: 999 },
    ])
    expect(result.today).toBe(9)
    expect(result.week?.success).toBe(12)
    expect(result.week?.fail).toBe(1)
    expect(result.ledger[0]).toMatchObject({ cost: 3, tokens: 300 })
    expect(result.ledger[2]).toMatchObject({ cost: 7, tokens: 700 })
  })
  it('preserves unknown, zero and missing outcomes separately', () => {
    expect(providerMetrics(endpoint, []).today).toBeNull()
    expect(providerMetrics(endpoint, []).ledger[0].cost).toBeNull()
    const result = providerMetrics(endpoint, [
      {
        account_id: 'k1',
        today_requests: 0,
        window_7d_requests: 4,
        total_tokens: 0,
      },
    ])
    expect(result.today).toBe(0)
    expect(result.week?.known).toBe(false)
    expect(result.ledger[2].tokens).toBe(0)
  })
  it('keeps missing or partial account outcomes unknown and uses the VM snapshot fallback', () => {
    const vm = {
      id: 'vm-test',
      window_7d_requests: 5,
      window_7d_success: 2,
      window_7d_errors: 3,
    }
    expect(
      vmWeekOutcome(vm, [{ account_id: 'vm-test', window_7d_requests: 5 }])
    ).toMatchObject({ known: true, success: 2, fail: 3 })
    expect(
      vmWeekOutcome({
        id: 'vm-test',
        window_7d_requests: 5,
        window_7d_success: 2,
      })
    ).toMatchObject({ known: false, req: 5 })
    expect(
      vmWeekOutcome({
        id: 'vm-test',
        window_7d_success: NaN,
        window_7d_errors: 0,
      }).known
    ).toBe(false)
    expect(
      vmWeekOutcome({
        id: 'vm-test',
        window_7d_success: 0,
        window_7d_errors: 0,
      }).known
    ).toBe(true)
  })
})
