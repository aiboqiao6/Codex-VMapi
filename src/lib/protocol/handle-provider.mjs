import { once } from 'node:events'
import { forwardProviderHttp } from '../transport/provider-http.mjs'
import { readApiJson } from '../transport/api-kernel-client.mjs'
import { responsesUrl, chatCompletionsUrl, upstreamAuthHeaders } from '../pool/api-presets.mjs'
import { ownerScopeFromRequest } from '../admin/resource-owner.mjs'
import { keyScopeFromRequest } from '../admin/key-scope.mjs'
import { applyProviderSystemPrompt } from '../core/gateway-settings.mjs'

export function supplierAccessError(req, users) {
  if (ownerScopeFromRequest(req, users).type !== 'platform')
    return {code:'api_backend_forbidden',message:'当前密钥不能使用平台供应商'}
  const scope=keyScopeFromRequest(req)
  if (scope.vm_pool_id || scope.allowed_vms?.length || !['all','openai'].includes(scope.group_type))
    return {code:'api_backend_scope_mismatch',message:'供应商密钥不能绑定 OAuth 账号池'}
  return null
}

/** API suppliers have their own key pool; an OAuth account/session is never selected here. */
export async function handleProviderProtocol({
  req,
  res,
  protocol,
  body,
  scheduler,
  logBag = {},
  json,
  writeSSEHeaders,
  forward = forwardProviderHttp,
  timeoutMs = 300000,
  routing = {},
} = {}) {
  const selected = scheduler.pick(body.model)
  if (!selected.ok)
    return json(res, selected.code === 'model_not_found' ? 404 : 503, {
      error: { code: selected.code, message: selected.message },
    })
  const { endpoint, key } = selected
  const format = endpoint.headers?.__wire_api || 'auto'
  const want = protocol === 'openai.responses' ? 'responses' : protocol === 'openai.chat' ? 'chat' : ''
  if (!want || (format !== 'auto' && format !== want))
    return json(res, 400, {
      error: {
        code: 'provider_protocol_mismatch',
        message: '供应商不支持此接口，请使用其配置的 Responses 或 Chat Completions 接口',
      },
    })
  const controller = new AbortController()
  const abort = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once?.('close', abort)
  req.once?.('aborted', abort)
  const started = Date.now()
  let upstream
  let failed = false
  const recordFailure = (_status, error) => {
    failed = true
    logBag.error_code = String(error?.code || 'provider_error').slice(0, 200)
    logBag.error_message = String(error?.message || '上游供应商请求失败').slice(0, 4000)
    logBag.final_state = 'incomplete'
  }
  try {
    const configured = Object.fromEntries(
      Object.entries(endpoint.headers || {}).filter(
        ([name]) =>
          !['__wire_api', 'auth_scheme', 'authorization', 'cookie', 'host', 'content-length', 'connection'].includes(
            name.toLowerCase(),
          ),
      ),
    )
    const headers = upstreamAuthHeaders('openai', key.api_key, { 'content-type': 'application/json', ...configured })
    const outbound = { ...applyProviderSystemPrompt(body, protocol, routing), model: selected.upstream_model }
    logBag.via = 'api-provider'
    logBag.account_id = key.id
    logBag.final_account_id = key.id
    logBag.attempt_count = 1
    logBag.upstream_model = selected.upstream_model
    upstream = await forward({
      url: (want === 'responses' ? responsesUrl : chatCompletionsUrl)(endpoint.base_url),
      headers,
      body: outbound,
      proxyUrl: key.proxy_url || '',
      signal: controller.signal,
      timeoutMs,
    })
    const status = Number(upstream.statusCode) || 502
    logBag.upstream_status = status
    if (status < 200 || status >= 300) {
      const payload = await readApiJson(upstream, 4 * 1024 * 1024)
      const error =
        typeof payload?.error === 'object'
          ? payload.error
          : { code: 'provider_error', message: '上游供应商返回 HTTP ' + status }
      recordFailure(status, error, upstream.headers)
      return json(res, status >= 400 ? status : 502, { error })
    }
    if (!body.stream) {
      const payload = await readApiJson(upstream, Infinity)
      if (!payload || typeof payload !== 'object') throw new Error('Invalid provider JSON')
      if (payload.error || payload.status === 'failed')
        recordFailure(status, payload.error || payload.response?.error, upstream.headers)
      else logBag.final_state = 'verified'
      logBag.usage = payload.usage || null
      return json(res, status, payload)
    }
    if (!String(upstream.headers?.['content-type'] || '').includes('text/event-stream'))
      throw Object.assign(new Error('供应商没有返回 SSE 流'), { code: 'provider_stream_invalid' })
    writeSSEHeaders(res)
    let buffer = ''
    let first = true
    for await (const chunk of upstream) {
      if (first) {
        logBag.first_token_ms = Date.now() - started
        first = false
      }
      let scanFrom = buffer.length
      buffer += chunk.toString('utf8')
      let end
      while ((end = buffer.indexOf('\n', scanFrom)) >= 0) {
        scanFrom = 0
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.startsWith('data:')) continue
        let event
        try {
          event = JSON.parse(line.slice(5).trim())
        } catch {
          continue
        }
        const error = event.error || (event.type === 'response.failed' ? event.response?.error : null)
        if (error) recordFailure(Number(error.status) || status, error, upstream.headers)
        const usage = event.usage || event.response?.usage
        if (usage) logBag.usage = usage
      }
      if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal })
    }
    logBag.final_state = failed ? 'incomplete' : 'verified'
    return res.end()
  } catch (error) {
    if (controller.signal.aborted) return
    recordFailure(502, {
      code: error.code || 'provider_transport_error',
      message: '供应商连接失败，请检查地址、密钥和代理',
    })
    if (res.headersSent) {
      res.write(
        'data: ' +
          JSON.stringify({ type: 'error', error: { code: logBag.error_code, message: logBag.error_message } }) +
          '\n\n',
      )
      return res.end()
    }
    return json(res, 502, { error: { code: logBag.error_code, message: logBag.error_message } })
  } finally {
    res.off?.('close', abort)
    req.off?.('aborted', abort)
    upstream?.destroy()
  }
}
