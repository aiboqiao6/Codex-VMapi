import { expect, it } from 'vitest'
import { trafficModelRows } from './traffic-models'

it('shows only actual GPT and custom models, with response duration weighted by requests', () => {
  expect(trafficModelRows([])).toEqual([])
  const rows = trafficModelRows([
    {
      model: 'custom-model',
      requests: 2,
      ttft_samples: 1,
      avg_first_token_ms: 10,
      avg_duration_ms: 100,
    },
    { model: 'custom-model', requests: 1, avg_duration_ms: 40 },
    { model: 'gpt-fixture', requests: 1 },
  ])
  expect(rows.map((row) => row.model)).toEqual(['custom-model', 'gpt-fixture'])
  expect(rows[0].avg_duration_ms).toBe(80)
})
