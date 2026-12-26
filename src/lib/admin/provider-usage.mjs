import { forwardProviderHttp } from '../transport/provider-http.mjs'

const invalid = () => Object.assign(new Error('额度查询配置无效'), { code: 'invalid_usage_query', status: 400 })
const fail = (code, message) => Object.assign(new Error(message), { code, status: 400 })
const PATH = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/
const FIELDS = [
  'enabled',
  'template',
  'base_url',
  'api_key',
  'user_id',
  'path',
  'remaining_path',
  'used_path',
  'total_path',
  'unit',
  'divisor',
  'timeout_seconds',
]

/** Declarative GET + JSON paths only. Query secrets never enter inference headers. */
export function normalizeUsageQuery(input = {}, previous = {}) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !FIELDS.includes(k))
  )
    throw invalid()
  if (Object.hasOwn(input, 'enabled') && typeof input.enabled !== 'boolean') throw invalid()
  const result = {
    enabled: false,
    template: 'sub2api',
    base_url: '',
    api_key: '',
    user_id: '',
    path: '/user/balance',
    remaining_path: 'balance',
    used_path: '',
    total_path: '',
    unit: 'USD',
    divisor: 1,
    timeout_seconds: 10,
    ...previous,
    ...input,
  }
  // Blank credential means keep the existing query credential; null explicitly clears it.
  result.api_key =
    input.api_key === null
      ? ''
      : input.api_key === '' || input.api_key === undefined
        ? previous.api_key || ''
        : input.api_key
  if (!['sub2api', 'newapi', 'custom'].includes(result.template)) throw invalid()
  for (const field of ['base_url', 'api_key', 'user_id', 'path', 'remaining_path', 'used_path', 'total_path', 'unit']) {
    if (
      typeof result[field] !== 'string' ||
      result[field].length > (field === 'api_key' ? 8192 : 2048) ||
      /[\r\n\0]/.test(result[field])
    )
      throw invalid()
    result[field] = result[field].trim()
  }
  if (result.base_url) {
    try {
      const url = new URL(result.base_url)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
        throw invalid()
      result.base_url = url.href.replace(/\/+$/, '').replace(/\/v1$/, '')
    } catch {
      throw invalid()
    }
  }
  if (
    !result.path.startsWith('/') ||
    result.path.startsWith('//') ||
    /[\\?#]/.test(result.path) ||
    /(^|\/)\.\.?($|\/)/.test(result.path)
  )
    throw invalid()
  for (const field of ['remaining_path', 'used_path', 'total_path']) {
    if (
      result[field] &&
      (!PATH.test(result[field]) ||
        result[field].split('.').some((p) => ['__proto__', 'constructor', 'prototype'].includes(p)))
    )
      throw invalid()
  }
  if (
    typeof result.divisor !== 'number' ||
    !Number.isFinite(result.divisor) ||
    result.divisor <= 0 ||
    !Number.isInteger(result.timeout_seconds) ||
    result.timeout_seconds < 1 ||
    result.timeout_seconds > 60
  )
    throw invalid()
  if (result.enabled && result.template === 'newapi' && !/^\d+$/.test(result.user_id)) throw invalid()
  if (
    result.enabled &&
    result.template === 'custom' &&
    ![result.remaining_path, result.used_path, result.total_path].some(Boolean)
  )
    throw invalid()
  return result
}

function at(value, path) {
  if (!path) return undefined
  for (const part of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined
    value = value[part]
  }
  return value
}
function amount(value, divisor = 1) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 && Number.isFinite(number / divisor) ? number / divisor : null
}
async function boundedJson(stream) {
  let size = 0
  const chunks = []
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > 1024 * 1024) {
      stream.destroy()
      throw fail('usage_response_too_large', '额度接口响应过大')
    }
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw fail('usage_invalid_response', '额度接口未返回有效 JSON')
  }
}

/** Read-only query using a selected enabled key's transport. Never mutates scheduler/cooling. */
export async function queryProviderUsage({ endpoint, keyId, forward = forwardProviderHttp } = {}) {
  const config = normalizeUsageQuery(endpoint?.usage_query || {})
  if (!config.enabled) throw fail('usage_not_configured', '尚未启用额度查询')
  const key = endpoint?.api_key_entries?.find((k) => !k.disabled && (!keyId || k.id === keyId))
  if ((keyId && !key) || (!config.api_key && !key?.api_key))
    throw fail('key_required', '请选择有效的上游 API Key 或填写查询凭据')
  const base = (config.base_url || endpoint.base_url || '').replace(/\/+$/, '').replace(/\/v1$/, '')
  const path =
    config.template === 'newapi' ? '/api/user/self' : config.template === 'sub2api' ? '/v1/usage' : config.path
  const url = new URL(base + path)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search)
    throw invalid()
  let stream
  try {
    stream = await forward({
      url: url.href,
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: 'Bearer ' + (config.api_key || key.api_key),
        ...(config.template === 'newapi' ? { 'New-Api-User': config.user_id } : {}),
      },
      proxyUrl: key?.proxy_url || '',
      timeoutMs: config.timeout_seconds * 1000,
    })
    if (stream.statusCode < 200 || stream.statusCode >= 300) {
      stream.destroy()
      throw fail('usage_http_error', '额度查询失败，HTTP ' + stream.statusCode)
    }
    const data = await boundedJson(stream)
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      data.success === false ||
      data.isValid === false ||
      data.error
    ) {
      throw fail('usage_invalid_response', '供应商返回额度查询失败')
    }
    let remaining,
      used,
      total,
      plan = '',
      unit = config.unit
    if (config.template === 'newapi') {
      if (data.success !== true) throw fail('usage_invalid_response', 'New API 未返回成功状态')
      remaining = amount(data.data?.quota, 500000)
      used = amount(data.data?.used_quota, 500000)
      total = remaining != null && used != null ? remaining + used : null
      plan = data.data?.group
    } else if (config.template === 'sub2api') {
      remaining = amount(data.remaining)
      used = amount(data.quota?.used)
      total = amount(data.quota?.limit)
      if (total === 0) {
        total = null
        used = null
      }
      plan = data.planName
      unit = data.unit || data.quota?.unit || unit
    } else {
      remaining = amount(at(data, config.remaining_path), config.divisor)
      used = amount(at(data, config.used_path), config.divisor)
      total = amount(at(data, config.total_path), config.divisor)
    }
    if (remaining == null && used != null && total != null) remaining = Math.max(0, total - used)
    if (
      remaining == null &&
      used == null &&
      total == null &&
      !(config.template === 'sub2api' && typeof plan === 'string' && plan.trim())
    ) {
      throw fail('usage_invalid_response', '额度响应缺少有效数值，请检查查询模板及字段路径')
    }
    return {
      remaining,
      used,
      total,
      plan_name: typeof plan === 'string' ? plan.slice(0, 100) : '',
      unit: typeof unit === 'string' ? unit.slice(0, 24) : config.unit,
      key_id: key?.id || null,
      queried_at: new Date().toISOString(),
    }
  } catch (error) {
    stream?.destroy()
    if (String(error.code || '').startsWith('usage_')) throw error
    throw fail(
      'usage_query_failed',
      error.name === 'AbortError' || error.name === 'TimeoutError' ? '额度查询超时' : '额度查询连接失败',
    )
  }
}
