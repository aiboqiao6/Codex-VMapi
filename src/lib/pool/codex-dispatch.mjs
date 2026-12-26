/** Per-account overrides affect ordinary inference only, never authorization or client-side tool execution. */
export const rushEnabled = vm => vm?.codex_backend === 'official_native' && vm.codex_dispatch?.rush === true

export function dispatchSettings(vm) {
  const value = vm?.codex_backend === 'official_native' ? vm.codex_dispatch : null
  return {
    rush: rushEnabled(vm),
    fast: value?.fast === true || (value?.fast == null && value?.speed === 'fast'),
  }
}

// Each quick control writes only its own flag. Do not retain legacy account model overrides.
export function validateDispatch(value, vm) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length ||
      Object.entries(value).some(([key, flag]) => !['fast', 'rush'].includes(key) || typeof flag !== 'boolean'))
    throw new TypeError('仅支持 Fast 和速刷开关')
  return { ...dispatchSettings(vm), ...value }
}

export function dispatchBody(body, vm, toolRoute) {
  const next = { ...body }
  if (toolRoute) {
    next.model = toolRoute.model || body.model
    if (toolRoute.tier) next.service_tier = toolRoute.tier
    else delete next.service_tier
  } else if (dispatchSettings(vm).fast) next.service_tier = 'priority'
  return next
}

export function dispatchQuota(vm, policy) {
  return rushEnabled(vm) ? { ...policy, limit_5h: 1, limit_7d: 1 } : policy
}

// Only transient local transport delays are optional. Authentication and 429 holds always win.
export function dispatchHold(vm, hold) {
  return rushEnabled(vm) && ['transport_error', 'upstream_5xx'].includes(hold?.reason) ? null : hold
}
