import type { ApiEndpoint } from '@/types/panel-api-endpoints'
import type { Vm } from '@/types/panel-vm'

export type AccountEntry =
  | { kind: 'account'; id: string; name: string; vm: Vm; testable: boolean }
  | {
      kind: 'provider'
      id: string
      name: string
      provider: ApiEndpoint
      testable: boolean
    }
export type AccountKind = 'all' | 'account' | 'provider' | 'empty'

export function accountEntries(
  vms: Vm[],
  providers: ApiEndpoint[]
): AccountEntry[] {
  return [
    ...vms.map((vm) => ({
      kind: 'account' as const,
      id: vm.id,
      name: vm.email || vm.name || vm.id,
      vm,
      testable:
        !!vm.has_token &&
        !vm.maintenance &&
        !vm.node_id &&
        (vm.claude_backend === 'original_cli' ||
          vm.codex_backend === 'official_native' ||
          (vm.codex_backend == null &&
            vm.oauth_source === 'official-auth-json')),
    })),
    ...providers.map((provider) => ({
      kind: 'provider' as const,
      id: provider.id,
      name: provider.name || provider.id,
      provider,
      testable:
        !provider.disabled &&
        !!provider.models?.length &&
        !!provider.api_key_entries?.some((key) => !key.disabled),
    })),
  ].sort((a, b) => a.name.localeCompare(b.name))
}

export function filterAccounts(
  entries: AccountEntry[],
  query: string,
  kind: AccountKind
) {
  const term = query.trim().toLowerCase()
  return entries.filter((entry) => {
    if (kind === 'empty' && (entry.kind !== 'account' || entry.vm.has_token))
      return false
    if (kind === 'account' && (entry.kind !== 'account' || !entry.vm.has_token))
      return false
    if (kind === 'provider' && entry.kind !== 'provider') return false
    const extra =
      entry.kind === 'account'
        ? [
            entry.vm.name,
            entry.vm.email,
            entry.vm.proxy?.host,
            entry.vm.proxy?.id,
          ]
        : [
            entry.provider.base_url,
            entry.provider.prefix,
            ...(entry.provider.models || []).map((model) => model.alias),
          ]
    return [entry.id, entry.name, ...extra]
      .join(' ')
      .toLowerCase()
      .includes(term)
  })
}
