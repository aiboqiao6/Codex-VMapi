export const protectionSwitches = [
  'login_protection_enabled',
  'reset_protection_enabled',
  'weekly_credits_enabled',
] as const

// Labels and bounds are shared by the editor and the save guard.
export const protectionNumbers = {
  login_protection_minutes: ['登录保护时长', 1, 10080, '分钟'],
  reset_threshold_percent: ['重置保护触发用量', 1, 100, '%'],
  reset_protection_minutes: ['重置后冷却时长', 1, 10080, '分钟'],
  near_limit_points: ['临近上限的预留量', 0, 30, '个百分点'],
  near_limit_concurrency: ['临近上限并发数', 1, 256, '个请求'],
  credit_cache_minutes: ['额外点数有效期', 1, 60, '分钟'],
  quota_cache_seconds: ['额度缓存有效期', 5, 600, '秒'],
  sync_interval_seconds: ['后台同步间隔', 10, 3600, '秒'],
  rate_limit_seconds: ['429 最短冷却时长', 1, 86400, '秒'],
} as const
