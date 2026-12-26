/** Current gateway controls; retired kernel/persona settings are intentionally absent. */
const bounds = {
  failover: {
    max_total_attempts: [1, 64],
    max_account_switches: [0, 63],
    max_same_account_retries: [0, 16],
    same_account_retry_delay_ms: [0, 10000],
  },
  pool: { fallback_wait_timeout_ms: [1000, 120000] },
}

export function systemPromptSettings(routing = {}) {
  const config = routing?.system_prompt
  return {
    enabled: config?.enabled === true,
    text: typeof config?.text === 'string' ? config.text.slice(0, 64000) : '',
  }
}

export function validateGatewaySettingsPatch(body, routing = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('settings must be an object')
  for (const name of ['system_prompt', ...Object.keys(bounds)]) {
    if (!Object.hasOwn(body, name)) continue
    const block = body[name]
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw new TypeError(name + ' must be an object')
    for (const [key, value] of Object.entries(block)) {
      if (name === 'system_prompt') {
        if (key === 'enabled' && typeof value === 'boolean') continue
        if (key === 'text' && typeof value === 'string' && value.length <= 64000) continue
        throw new TypeError('system_prompt.' + key + ' is invalid')
      }
      // Other live scheduler fields are validated by their own normalizers.
      const limit = bounds[name][key]
      if (limit && (!Number.isInteger(value) || value < limit[0] || value > limit[1]))
        throw new TypeError(name + '.' + key + ' is invalid')
    }
  }
  if (Object.hasOwn(body, 'logging')) {
    const config = body.logging
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('logging must be an object')
    for (const [key, min, max] of [['retain_days', 1, 90], ['debug_retain_days', 1, 90], ['max_mb', 0, 102400]]) {
      if (Object.hasOwn(config, key) && (!Number.isInteger(config[key]) || config[key] < min || config[key] > max))
        throw new TypeError('logging.' + key + ' is invalid')
    }
    if (Object.hasOwn(config, 'mode') && !['off', 'normal', 'debug'].includes(config.mode)) throw new TypeError('logging.mode is invalid')
    const merged = { ...(routing.logging || {}), ...config }
    const retainDays = Number(merged.retain_days ?? 7)
    if (Number(merged.debug_retain_days ?? Math.min(3, retainDays)) > retainDays)
      throw new TypeError('debug log retention cannot exceed summary retention')
  }
}

/** Append, never replace caller instructions, tools or history. */
export function applyProviderSystemPrompt(body, protocol, routing) {
  const { enabled, text } = systemPromptSettings(routing)
  if (!enabled || !text.trim()) return body
  if (protocol === 'openai.responses') {
    if (body.instructions != null && typeof body.instructions !== 'string') throw new TypeError('instructions must be a string')
    return { ...body, instructions: [body.instructions, text].filter(Boolean).join('\n\n') }
  }
  if (protocol === 'openai.chat') {
    if (!Array.isArray(body.messages)) throw new TypeError('messages must be an array')
    const messages = [...body.messages]
    const next = messages.findIndex((message) => !['system', 'developer'].includes(message?.role))
    messages.splice(next < 0 ? messages.length : next, 0, { role: 'system', content: text })
    return { ...body, messages }
  }
  return body
}
