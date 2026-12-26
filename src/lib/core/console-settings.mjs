export const CONSOLE_DEFAULTS = Object.freeze({ account_refresh_seconds: 5 })
export const PROVIDER_DEFAULTS = Object.freeze({
  request_timeout_seconds: 300,
  test_timeout_seconds: 120,
  test_max_output_tokens: 8192,
})
const blocks = { console: CONSOLE_DEFAULTS, providers: PROVIDER_DEFAULTS }
const limits = {
  account_refresh_seconds: [0, 120],
  request_timeout_seconds: [5, 1800],
  test_timeout_seconds: [5, 600],
  test_max_output_tokens: [64, 32768],
}

export function consoleSettings(routing = {}) {
  const result = {}
  for (const [name, defaults] of Object.entries(blocks)) {
    result[name] = { ...defaults }
    for (const key of Object.keys(defaults)) {
      const value = routing[name]?.[key],
        [min, max] = limits[key]
      if (Number.isInteger(value) && value >= min && value <= max) result[name][key] = value
    }
  }
  return result
}

/** Validate before persistence; a typo or invalid value never appears to save successfully. */
export function validateConsoleSettingsPatch(body) {
  for (const [name, defaults] of Object.entries(blocks)) {
    if (!Object.hasOwn(body || {}, name)) continue
    const block = body[name]
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw new TypeError(name + ' must be an object')
    for (const [key, value] of Object.entries(block)) {
      const bounds = limits[key]
      if (
        !Object.hasOwn(defaults, key) ||
        !bounds ||
        !Number.isInteger(value) ||
        value < bounds[0] ||
        value > bounds[1]
      )
        throw new TypeError(name + '.' + key + ' is invalid')
    }
  }
}
