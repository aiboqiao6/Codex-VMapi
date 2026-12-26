import type { Vm } from '@/types/panel-vm'
import { api } from '@/lib/api'
import type { TestChatResult } from './test-chat-types'

export const PELICAN_PROMPT =
  '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要有任何限制'

type ChatOptions = {
  model: string
  prompt: string
  maxTokens: number
  reasoningEffort: string
  failurePolicy?: string
  signal?: AbortSignal
  onText?: (text: string) => void
}

/** The server pins this diagnostic to the account, serializes all tests globally,
 * and acquires the same account concurrency lease as normal inference.
 * Operator scheduling does not block diagnostics; no temporary API key is created. */
export async function gatewayAccountChat(
  vm: Vm,
  options: ChatOptions
): Promise<TestChatResult> {
  const started = Date.now()
  try {
    options.signal?.throwIfAborted()
    const result = await api<TestChatResult>(
      `/api/panel/vms/${encodeURIComponent(vm.id)}/test-chat`,
      {
        method: 'POST',
        signal: options.signal,
        body: JSON.stringify({
          model: options.model,
          prompt: options.prompt || PELICAN_PROMPT,
          manual_pelican: true,
          max_tokens: options.maxTokens,
          reasoning_effort: options.reasoningEffort,
          failure_policy: options.failurePolicy,
        }),
      }
    )
    options.onText?.(result.text || '')
    return result
  } catch (error) {
    const message = options.signal?.aborted
      ? '已停止测试'
      : error instanceof Error
        ? error.message
        : '测试失败'
    return {
      ok: false,
      vm_id: vm.id,
      model: options.model,
      duration_ms: Date.now() - started,
      log: [{ at: new Date().toISOString(), level: 'error', message }],
      error: { message },
    }
  }
}
