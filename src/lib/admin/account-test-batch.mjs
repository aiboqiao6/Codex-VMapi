import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson, isValidVmId } from '../vm/vm-file.mjs'

const fail = (status, message) => Object.assign(new Error(message), { status })
const active = (job) => job && ['running', 'cancelling'].includes(job.status)

/** Controller-owned task. Browser disconnects never own its cancellation signal.
 * A controller restart marks unfinished work interrupted instead of replaying inference. */
export class AccountTestBatch {
  constructor({ root, readVm, runTest, review }) {
    this.file = path.join(root, '.runtime/account-test-batch.json')
    this.readVm = readVm
    this.runTest = runTest
    this.review = review
    try {
      this.job = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      this.job = null
    }
    if (active(this.job)) {
      this.job.status = 'interrupted'
      for (const item of this.job.items) if (['queued', 'running'].includes(item.state)) item.state = 'cancelled'
      this.job.finished_at = new Date().toISOString()
      this.save()
    }
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    atomicWriteJson(this.file, this.job, { mode: 0o600 })
  }
  snapshot({ results = false } = {}) {
    if (!this.job) return null
    return structuredClone({
      ...this.job,
      items: this.job.items.filter((item) => item.vm?.id).map((item) => {
        if (results) return item
        const { result, ...summary } = item
        return {
          ...summary,
          ok: result?.ok,
          characters: typeof result?.text === 'string' ? Array.from(result.text).length : 0,
        }
      }),
    })
  }
  start(body) {
    if (active(this.job)) throw fail(409, '已有一批账号测试正在运行')
    const vmIds = body?.vm_ids ?? []
    if (
      !Array.isArray(vmIds) ||
      (body?.providers != null && (!Array.isArray(body.providers) || body.providers.length > 0)) ||
      !vmIds.length ||
      vmIds.length > 100 ||
      new Set(vmIds).size !== vmIds.length ||
      vmIds.some((id) => typeof id !== 'string' || !isValidVmId(id)) ||
      typeof body.model !== 'string' || !body.model.trim() || body.model.length > 200 ||
      typeof body.prompt !== 'string' ||
      !body.prompt.trim() ||
      body.prompt.length > 16000 ||
      (body.concurrency != null && (!Number.isInteger(body.concurrency) || body.concurrency < 1 || body.concurrency > 100)) ||
      (body.mode != null && !['round_robin', 'parallel'].includes(body.mode)) ||
      (body.failure_policy != null && !['cooldown', 'keep'].includes(body.failure_policy)) ||
      typeof body.reasoning_effort !== 'string' ||
      !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(body.reasoning_effort)
    )
      throw fail(400, '批量测试参数无效（最多 100 个 Codex 账号）')
    const items = vmIds.map((id) => {
      const vm = this.readVm(id)
      if (!vm || vm.node_id || vm.codex_backend !== 'official_native') throw fail(400, `账号不可测试：${id}`)
      return {
        kind: 'account',
        vm: { id, name: vm.name, email: vm.email, platform: 'openai', family: 'codex' },
        state: 'queued',
        result: null,
      }
    })
    const concurrency = Math.min(body.concurrency ?? (body.mode === 'parallel' ? 8 : 1), items.length)
    this.controller = new AbortController()
    const previous = this.job
    this.job = {
      id: randomUUID(),
      status: 'running',
      created_at: new Date().toISOString(),
      mode: concurrency > 1 ? 'parallel' : 'round_robin',
      concurrency,
      failure_policy: body.failure_policy || 'cooldown',
      model: body.model.trim(),
      prompt: body.prompt,
      reasoning_effort: body.reasoning_effort,
      items,
    }
    try {
      this.save()
    } catch (error) {
      this.job = previous
      throw error
    }
    this.done = this.run(this.job, this.controller.signal).catch((error) => {
      this.job.status = 'failed'
      this.job.error = '后台任务保存失败，请检查服务日志'
      this.job.finished_at = new Date().toISOString()
      for (const item of this.job.items) if (['queued', 'running'].includes(item.state)) item.state = 'cancelled'
      console.error('[account-test-batch] failed', { code: error.code || error.name })
      try {
        this.save()
      } catch (saveError) {
        console.error('[account-test-batch] persist failed', { code: saveError.code })
      }
    })
    return this.snapshot()
  }
  cancel() {
    if (active(this.job)) {
      this.job.status = 'cancelling'
      this.save()
      this.controller?.abort()
    }
    return this.snapshot()
  }
  async run(job, signal) {
    const runItem = async (item) => {
      if (signal.aborted) return
      item.state = 'running'
      this.save()
      try {
        item.result = await this.runTest(item.vm.id, job, signal)
      } catch (error) {
        item.result = {
          ok: false,
          duration_ms: 0,
          log: [],
          error: { message: signal.aborted ? '已停止测试' : '账号测试失败', code: error.code || 'test_failed' },
        }
      }
      item.state = signal.aborted ? 'cancelled' : 'done'
      item.review_revision = this.readVm(item.vm.id)?.account_health?.revision || null
      this.save()
    }
    let cursor = 0
    await Promise.all(Array.from({ length: job.concurrency }, async () => {
      while (!signal.aborted && cursor < job.items.length) await runItem(job.items[cursor++])
    }))
    for (const item of job.items) if (['queued', 'running'].includes(item.state)) item.state = 'cancelled'
    // Publish human-review records only after all inference work finishes.
    for (const item of job.items)
      if (item.state === 'done' && item.result?.ok) {
        try {
          await this.review(item.vm.id, item.result, job, item.review_revision)
        } catch (error) {
          item.review_error = '评审记录生成失败'
          console.error('[account-test-batch] review failed', { vm_id: item.vm.id, code: error.code || error.name })
        }
      }
    job.status = signal.aborted ? 'cancelled' : 'completed'
    job.finished_at = new Date().toISOString()
    this.save()
  }
}
