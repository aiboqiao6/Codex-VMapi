import type { ProviderUsageQuery } from '@/types/panel-api-endpoints'

export function usageQueryDraft(
  config?: ProviderUsageQuery
): ProviderUsageQuery {
  return {
    enabled: false,
    template: 'sub2api',
    base_url: '',
    user_id: '',
    path: '/user/balance',
    remaining_path: 'balance',
    used_path: '',
    total_path: '',
    unit: 'USD',
    divisor: 1,
    timeout_seconds: 10,
    ...config,
    api_key: '',
  }
}

export function usageQueryPayload(config: ProviderUsageQuery) {
  const { has_api_key: _hasKey, ...payload } = config
  return payload
}

export function providerWebsite(value?: string): string | undefined {
  try {
    const url = new URL(value || '')
    if (
      ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return url.href
  } catch {
    /* Old records without a website have no link. */
  }
}
