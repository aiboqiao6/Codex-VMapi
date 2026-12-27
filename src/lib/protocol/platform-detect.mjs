/**
 * Inbound platform from model id. Unknown models fail closed.
 */
import { SKIP_GPT, isGptSeriesId } from './gpt-ids.mjs'
export function detectInboundPlatform(model) {
  const raw = String(model || '').trim()
  if (!raw) {
    return {
      ok: false,
      code: 'model_required',
      message: 'model is required',
    }
  }
  const id = raw.split('/').filter(Boolean).pop() || raw
  const lower = id.toLowerCase()
  if (SKIP_GPT.test(lower)) {
    return {
      ok: false,
      code: 'model_not_supported',
      message: `model '${raw}' is not a GPT chat model`,
    }
  }
  if (isGptSeriesId(id)) return { ok: true, platform: 'openai', model: id }
  return {
    ok: false,
    code: 'model_not_supported',
    message: `model '${raw}' is not recognized. No hop.`,
  }
}
