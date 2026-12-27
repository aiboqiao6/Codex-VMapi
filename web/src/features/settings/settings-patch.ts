import { protectionNumbers, protectionSwitches } from './protection-values'

type Block = Record<string, unknown>
type Shape = { [key: string]: true | Shape }
const editable: Shape = {
  sticky: { enabled: true, ttl_seconds: true, outbound_session: true },
  websocket: { enabled: true },
  codex: {
    enabled: true,
    websocket: { enabled: true },
    clients: { official_codex: true, openai_compatible: true },
    protocols: { 'openai.responses': { enabled: true, mode: true } },
    convert: { chat_to_codex: true, completions_to_codex: true },
    quota: {
      limit_5h: true,
      limit_7d: true,
      max_concurrency: true,
      max_rpm: true,
      max_sessions: true,
      ...Object.fromEntries(
        [...Object.keys(protectionNumbers), ...protectionSwitches].map(
          (key) => [key, true]
        )
      ),
    },
    account_testing: {
      enabled: true,
      prompt: true,
      model: true,
      reasoning_effort: true,
      retest_interval_hours: true,
      error_retry_minutes: true,
      notification_cooldown_seconds: true,
    },
  },
  logging: {
    mode: true,
    retain_days: true,
    debug_retain_days: true,
    max_mb: true,
  },
  notify: {
    enabled: true,
    interval_sec: true,
    cooldown_sec: true,
    digest_sec: true,
    min_available: true,
    run_on_start: true,
    console_url: true,
    events: true,
    telegram: { enabled: true, bot_token: true, chat_id: true },
    wecom: { enabled: true, webhook: true, mention_all: true },
  },
  providers: {
    request_timeout_seconds: true,
    test_timeout_seconds: true,
    test_max_output_tokens: true,
  },
  console: { account_refresh_seconds: true },
  failover: {
    max_total_attempts: true,
    max_account_switches: true,
    max_same_account_retries: true,
    same_account_retry_delay_ms: true,
  },
  pool: { fallback_wait_timeout_ms: true },
  system_prompt: { enabled: true, text: true },
}
const object = (value: unknown): Block =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Block)
    : {}

/** Only edited fields from the current UI; retired settings never hitchhike on save. */
export function settingsPatch(
  draft: Block,
  baseline: Block,
  shape: Shape = editable
) {
  const patch: Block = {}
  for (const [key, fields] of Object.entries(shape)) {
    if (!Object.prototype.hasOwnProperty.call(draft, key)) continue
    if (fields !== true) {
      const changes = settingsPatch(
        object(draft[key]),
        object(baseline[key]),
        fields
      )
      if (Object.keys(changes).length) patch[key] = changes
    } else if (JSON.stringify(draft[key]) !== JSON.stringify(baseline[key])) {
      patch[key] = draft[key]
    }
  }
  if (shape === editable) {
    const testing = object(object(patch.codex).account_testing)
    for (const key of ['prompt', 'model'])
      if (typeof testing[key] === 'string') testing[key] = testing[key].trim()
  }
  return patch
}

/** Keep invalid draft numbers out of JSON (NaN would silently become null). */
export function settingsValidation(draft: Block): string | undefined {
  const rules: [string, number, number, boolean?][] = [
    ['codex.quota.limit_5h', 0.3, 0.95, true],
    ['codex.quota.limit_7d', 0.3, 1, true],
    ['console.account_refresh_seconds', 0, 120],
    ['providers.request_timeout_seconds', 5, 1800],
    ['providers.test_timeout_seconds', 5, 600],
    ['providers.test_max_output_tokens', 64, 32768],
    ['failover.max_total_attempts', 1, 64],
    ['failover.max_account_switches', 0, 63],
    ['failover.max_same_account_retries', 0, 16],
    ['failover.same_account_retry_delay_ms', 0, 10000],
    ['pool.fallback_wait_timeout_ms', 1000, 120000],
    ['logging.retain_days', 1, 90],
    ['logging.debug_retain_days', 1, 90],
    ['logging.max_mb', 0, 102400],
    ['codex.account_testing.retest_interval_hours', 0.1, 8760, true],
    ['codex.account_testing.error_retry_minutes', 1, 10080, true],
    ['codex.account_testing.notification_cooldown_seconds', 10, 86400, true],
    ['notify.interval_sec', 15, 86400],
    ['notify.cooldown_sec', 30, 86400],
    ['notify.digest_sec', 300, 86400],
    ['notify.min_available', 1, 1000],
  ]
  for (const [path, min, max, decimal] of rules) {
    const keys = path.split('.')
    let parent = draft
    for (const key of keys.slice(0, -1)) parent = object(parent[key])
    const key = keys[keys.length - 1]
    if (!Object.prototype.hasOwnProperty.call(parent, key)) continue
    const value = parent[key]
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      (!decimal && !Number.isInteger(value)) ||
      value < min ||
      value > max
    )
      return `数值须在 ${min}–${max} 之间${decimal ? '' : '，并填写整数'}`
  }
  const quota = object(object(draft.codex).quota)
  for (const key of protectionSwitches) {
    if (key in quota && typeof quota[key] !== 'boolean')
      return '额度保护开关无效'
  }
  for (const [key, [label, min, max]] of Object.entries(protectionNumbers)) {
    const value = quota[key]
    if (
      key in quota &&
      (typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < min ||
        value > max)
    )
      return `${label}须填写 ${min}–${max} 之间的整数`
  }
  const logging = object(draft.logging)
  if (Number(logging.debug_retain_days) > Number(logging.retain_days))
    return '调试日志保留天数不能超过普通日志'
  if (String(object(draft.system_prompt).text ?? '').length > 64000)
    return '系统提示词不能超过 64000 字符'
  const testing = object(object(draft.codex).account_testing)
  if (
    typeof testing.prompt === 'string' &&
    (!testing.prompt.trim() || testing.prompt.length > 16000)
  )
    return '账号测试提示词需填写 1–16000 字符'
  if (typeof testing.model === 'string' && testing.model.length > 200)
    return '测试模型名称不能超过 200 字符'
  return undefined
}
