import { expect, it } from 'vitest'
import {
  activeFilterCount,
  filtersToApi,
  filtersToSearch,
  searchToFilters,
  usageLogFiltersQuery,
  validateLogsSearch,
} from './search'

it('preserves the upstream key through URL, draft, list query and filter count', () => {
  const search = validateLogsSearch({ accountId: ' ek_supplier ' })
  const draft = searchToFilters(search)
  expect(filtersToSearch(draft)).toEqual({ accountId: 'ek_supplier' })
  expect(usageLogFiltersQuery(filtersToApi(draft, [])).get('account_id')).toBe(
    'ek_supplier'
  )
  expect(activeFilterCount(draft)).toBe(1)
})

it('ignores invalid account filters', () => {
  const draft = searchToFilters(validateLogsSearch({ accountId: {} }))
  expect(filtersToSearch(draft)).toEqual({})
  expect(usageLogFiltersQuery(filtersToApi(draft, [])).has('account_id')).toBe(
    false
  )
})
