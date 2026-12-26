/** Token normalization and calendar boundaries. No monetary accounting. */
import { extractOpenaiUsage, isOpenaiWireUsage } from '../protocol/openai-usage.mjs'
export function shanghaiDay(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

/** Shanghai calendar-day start as UTC ISO (for request_logs.ts). */
export function shanghaiDayStartIso(d = new Date()) {
  return new Date(`${shanghaiDay(d)}T00:00:00+08:00`).toISOString()
}

function n(v) {
  const x = Number(v)
  return Number.isFinite(x) && x > 0 ? x : 0
}

function webSearchRequestsOf(usage) {
  const v = usage?.server_tool_use?.web_search_requests ?? usage?.web_search_requests ?? 0
  const x = Number(v)
  return Number.isFinite(x) && x > 0 ? x : 0
}

/**
 * DISJOINT usage, idempotent. OpenAI wire shape (inclusive input) is converted
 * to Anthropic cache names so a second pass is a no-op.
 */
export function normalizeUsage(usage = {}) {
  if (!usage || typeof usage !== 'object') return {}
  const extracted = extractOpenaiUsage(usage)
  const details = usage.input_tokens_details || usage.prompt_tokens_details || {}
  const input = usage.input_tokens ?? usage.tokens_in ?? usage.prompt_tokens ?? extracted?.input_tokens
  const output = usage.output_tokens ?? usage.tokens_out ?? usage.completion_tokens ?? extracted?.output_tokens
  const cacheRead =
    usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? details.cached_tokens ?? extracted?.cached_tokens
  const cacheCreate =
    usage.cache_creation_tokens ??
    usage.cache_creation_input_tokens ??
    details.cache_creation_tokens ??
    details.cache_write_tokens ??
    extracted?.cache_write_tokens
  const web_search_requests = webSearchRequestsOf(usage)
  if (isOpenaiWireUsage(usage)) {
    const read = n(cacheRead)
    const write = n(cacheCreate)
    const inp = n(input)
    return {
      ...usage,
      input_tokens: Math.max(inp - read - write, 0),
      output_tokens: output,
      cache_read_tokens: read,
      cache_read_input_tokens: read,
      cache_creation_tokens: write,
      cache_creation_input_tokens: write,
      web_search_requests,
    }
  }
  return {
    ...usage,
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? cacheRead,
    cache_creation_tokens: cacheCreate,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? cacheCreate,
    web_search_requests,
  }
}
