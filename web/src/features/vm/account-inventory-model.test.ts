import type { ApiEndpoint } from '@/types/panel-api-endpoints'
import type { Vm } from '@/types/panel-vm'
import { describe, expect, it } from 'vitest'
import { accountEntries, filterAccounts } from './account-inventory-model'

describe('unified account inventory', () => {
  it('allows native OAuth accounts from existing panel responses that omit backend, without enabling legacy or remote accounts', () => {
    const rows = [
      { id: 'vm-native', has_token: true, oauth_source: 'official-auth-json' },
      { id: 'vm-legacy', has_token: true, oauth_source: 'codex-credentials' },
      {
        id: 'vm-remote',
        has_token: true,
        oauth_source: 'official-auth-json',
        node_id: 'remote',
      },
      {
        id: 'vm-explicit',
        has_token: true,
        oauth_source: 'official-auth-json',
        codex_backend: 'legacy',
      },
    ] as Vm[]
    expect(
      accountEntries(rows, [])
        .filter((row) => row.testable)
        .map((row) => row.id)
    ).toEqual(['vm-native'])
  })
  const vms = [
    {
      id: 'vm-01',
      name: 'OAuth',
      has_token: true,
      codex_backend: 'official_native',
    },
    { id: 'vm-02', name: 'Empty', has_token: false },
  ] as Vm[]
  const providers = [
    {
      id: 'ep_01',
      name: 'API',
      base_url: 'https://upstream.invalid',
      models: [{ name: 'remote', alias: 'coding' }],
      api_key_entries: [
        { id: 'ek_01', api_key: 'masked', cooldown_until: 4070908800000 },
      ],
    },
  ] as ApiEndpoint[]
  it('combines accounts, containers and suppliers without treating old supplier cooldown as a gate', () => {
    const entries = accountEntries(vms, providers)
    expect(entries).toHaveLength(3)
    expect(
      entries
        .filter((row) => row.testable)
        .map((row) => row.id)
        .sort()
    ).toEqual(['ep_01', 'vm-01'])
  })
  it('filters each kind and searches supplier models alongside account names', () => {
    const entries = accountEntries(vms, providers)
    expect(filterAccounts(entries, '', 'empty').map((row) => row.id)).toEqual([
      'vm-02',
    ])
    expect(filterAccounts(entries, '', 'account').map((row) => row.id)).toEqual(
      ['vm-01']
    )
    expect(
      filterAccounts(entries, 'coding', 'all').map((row) => row.id)
    ).toEqual(['ep_01'])
  })
})
