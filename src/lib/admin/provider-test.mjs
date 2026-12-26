import { EventEmitter } from 'node:events'
import { ApiScheduler } from '../pool/api-scheduler.mjs'
import { handleProviderProtocol } from '../protocol/handle-provider.mjs'
import { consoleSettings } from '../core/console-settings.mjs'

/** Pinned supplier inference. No OAuth health observer, review or cooldown is involved. */
export async function runProviderTest({ endpoint, model, prompt, signal, forward, routing = {} } = {}) {
  const started = Date.now()
  const config = consoleSettings(routing).providers
  if (!endpoint || endpoint.disabled)
    return {
      ok: false,
      duration_ms: 0,
      log: [],
      error: { code: 'provider_unavailable', message: '上游已停用或不存在' },
    }
  const scheduler = new ApiScheduler()
  scheduler.reload([{ ...endpoint, prefix: '' }])
  const chat = endpoint.headers?.__wire_api === 'chat'
  const req = new EventEmitter()
  const res = Object.assign(new EventEmitter(), { writableFinished: false, headersSent: false })
  const abort = () => req.emit('aborted')
  signal?.addEventListener('abort', abort, { once: true })
  let response
  try {
    if (signal?.aborted) throw Object.assign(new Error('已停止测试'), { code: 'aborted' })
    await handleProviderProtocol({
      req,
      res,
      scheduler,
      forward,
      logBag: {},
      timeoutMs: config.test_timeout_seconds * 1000,
      protocol: chat ? 'openai.chat' : 'openai.responses',
      body: chat
        ? {
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: config.test_max_output_tokens,
            stream: false,
          }
        : { model, input: prompt, max_output_tokens: config.test_max_output_tokens, stream: false },
      json: (_res, status, body) => {
        response = { status, body }
        res.writableFinished = true
      },
    })
    if (signal?.aborted) throw Object.assign(new Error('已停止测试'), { code: 'aborted' })
    const payload = response?.body
    const text = chat
      ? payload?.choices?.[0]?.message?.content
      : payload?.output_text ||
        payload?.output
          ?.flatMap((item) => item.content || [])
          .filter((item) => item.type === 'output_text')
          .map((item) => item.text || '')
          .join('')
    const ok =
      response?.status >= 200 &&
      response.status < 300 &&
      !payload?.error &&
      payload?.status !== 'failed' &&
      typeof text === 'string' &&
      !!text.trim()
    return {
      ok,
      model,
      duration_ms: Date.now() - started,
      log: [],
      text: typeof text === 'string' ? text : '',
      error: ok ? null : payload?.error || { code: 'provider_test_failed', message: '上游未返回有效文本' },
    }
  } catch (error) {
    return {
      ok: false,
      model,
      duration_ms: Date.now() - started,
      log: [],
      error: { code: error.code || 'provider_test_failed', message: signal?.aborted ? '已停止测试' : '上游测试失败' },
    }
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}
