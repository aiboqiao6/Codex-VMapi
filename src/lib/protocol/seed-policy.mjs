export function isTelemetryEnabled(pol = {}) {
  return pol.telemetry_disabled === false
}

export function defaultSeedPolicy(partial = {}) {
  const telemetryDisabled = !isTelemetryEnabled(partial)
  return {
    telemetry_disabled: telemetryDisabled,
    // Mirrors. Callers must not read these to decide if telemetry is on.
    disable_nonessential_traffic: !telemetryDisabled,
    grove_enabled: false,
    do_not_track: telemetryDisabled,
    reject_client_settings: partial.reject_client_settings !== false,
    reject_client_metadata_identity: partial.reject_client_metadata_identity !== false,
    theme: partial.theme || 'dark',
    extra_env: partial.extra_env && typeof partial.extra_env === 'object' ? partial.extra_env : {},
    settings_json_override:
      partial.settings_json_override && typeof partial.settings_json_override === 'object'
        ? partial.settings_json_override
        : null,
  }
}

/**
 * New slots default to telemetry off. Only an explicit override enables uploads.
 */
export function standardSeedPolicy(partial = {}) {
  return defaultSeedPolicy({
    telemetry_disabled: true,
    ...partial,
  })
}
