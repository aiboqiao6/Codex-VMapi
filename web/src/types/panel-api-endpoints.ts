import type { AuthScheme } from './panel-vm'

export type ApiKeyEntry = {
  id: string
  /**
   * GET 列表里恒为掩码态（如 `abcd…wxyz`），可以直接展示。
   * 只有 POST 创建 / 追加 key 的响应里这个字段才是明文，那种一次性展示场景
   * 不要把它塞进 title、console、toast body，用完即弃。
   */
  api_key: string
  key_suffix?: string
  proxy_url?: string
  proxy_id?: string
  disabled?: boolean
  cooldown_until?: number
}

export type ApiModelEntry = {
  id?: string
  name: string
  alias: string
  image?: boolean
  thinking?: { levels: string[] }
}

export type ApiEndpointPreset = {
  kind: string
  label: string
  base_url: string
  protocol: string
}

export type ProviderUsageQuery = {
  enabled: boolean
  template: 'sub2api' | 'newapi' | 'custom'
  base_url?: string
  /** Empty preserves saved credential; null explicitly clears it. */
  api_key?: string | null
  has_api_key?: boolean
  user_id?: string
  path?: string
  remaining_path?: string
  used_path?: string
  total_path?: string
  unit?: string
  divisor?: number
  timeout_seconds?: number
}

export type ProviderUsageResult = {
  remaining: number | null
  used: number | null
  total: number | null
  unit: string
  plan_name: string
  queried_at: string
  key_id: string | null
}

export type ApiEndpoint = {
  id: string
  name?: string
  base_url?: string
  website_url?: string
  usage_query?: ProviderUsageQuery
  updated_at?: string
  prefix?: string
  priority?: number
  disabled?: boolean
  disable_cooling?: boolean
  kind?: 'claude' | 'openai' | 'custom'
  protocol?: 'anthropic' | 'openai'
  wire_api?: 'auto' | 'responses' | 'chat'
  /** 上游认证方案，后端 `endpointAuthScheme()` 计算得出，openai 协议恒为 bearer。 */
  auth_scheme?: AuthScheme
  headers?: Record<string, string>
  api_key_entries?: ApiKeyEntry[]
  models?: ApiModelEntry[]
}

export type ApiEndpointsPayload = {
  provider_details_version?: number
  refresh_interval_seconds?: number
  items?: ApiEndpoint[]
  presets?: ApiEndpointPreset[]
}
