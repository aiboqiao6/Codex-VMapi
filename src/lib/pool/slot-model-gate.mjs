import { getGptPolicyCatalogIds } from '../protocol/gpt-model-policy.mjs'
import { isCodexCatalogModel } from '../protocol/models.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'

export function normalizeAllowedModels(raw) {
  if (raw == null) return null
  if (!Array.isArray(raw)) return null
  const ids = [...new Set(raw.map((item) => String(item || '').trim()).filter(Boolean))]
  return ids.length ? ids : null
}

function modelKeys(model) {
  const raw = String(model || '').trim()
  if (!raw) return []
  return [raw.toLowerCase()]
}

function keysIntersect(left, right) {
  for (const a of left) {
    for (const b of right) {
      if (a === b) return true
      if (a.startsWith(`${b}-`) || b.startsWith(`${a}-`)) return true
    }
  }
  return false
}

export function modelMatchesAllowlist(model, allowed) {
  const list = normalizeAllowedModels(allowed)
  if (!list) return true
  const requestKeys = modelKeys(model)
  if (!requestKeys.length) return false
  for (const item of list) {
    if (keysIntersect(requestKeys, modelKeys(item))) return true
  }
  return false
}

export function parseAllowedModelsPatch(raw, opts = {}) {
  if (raw == null) return { ok: true, value: null }
  if (!Array.isArray(raw)) return { ok: false, error: 'allowed_models must be an array' }
  if ((opts.vm && !isCodexVm(opts.vm)) || (opts.platform && !['openai', 'gpt', 'codex'].includes(opts.platform)))
    return { ok: false, error: 'unsupported account platform' }
  const catalog = new Set(getGptPolicyCatalogIds({ enabledOnly: false }).map((id) => id.toLowerCase()))
  const ids = []
  for (const item of raw) {
    const value = String(item || '').trim()
    if (!value) continue
    if (!catalog.has(value.toLowerCase())) return { ok: false, error: `unknown model: ${value}` }
    ids.push(value)
  }
  return { ok: true, value: normalizeAllowedModels(ids) }
}

export function slotAllowsModel({ vm, account = null, model } = {}) {
  const modelKey = String(model || '').trim()
  if (!modelKey) return { ok: true }
  if (!isCodexVm(vm) || !isCodexCatalogModel(modelKey)) return { ok: false, reason: 'codex_model_required' }
  const canonical = modelKey
  const deniedUntil = Number(account?.unified?.model_denied_until?.[canonical]) || 0
  if (deniedUntil > Date.now()) return { ok: false, reason: 'model_not_supported' }
  const allowed = normalizeAllowedModels(vm?.policy?.allowed_models)
  if (allowed && !modelMatchesAllowlist(modelKey, allowed)) {
    return { ok: false, reason: 'model_not_allowed' }
  }
  return { ok: true }
}
