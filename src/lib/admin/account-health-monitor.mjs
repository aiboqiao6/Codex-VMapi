import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { getVm, listVms, patchVmRecord } from '../vm/vm-registry.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'
import { saveAccountReview } from './account-review.mjs'
import { recordAccountAlert } from './account-alerts.mjs'
import {
  accountFailureKind,
  accountHealthBlocked,
  accountHealthOf,
  setEmergencyAccountGuard,
  clearEmergencyAccountGuard,
  normalizeAccountTesting,
  reauthorizationProtectionUntil,
} from '../pool/account-health-policy.mjs'
import { readRoutingConfigFile } from '../core/config.mjs'
import { normalizeOpenAIQuotaPolicy } from '../pool/openai-quota-policy.mjs'

const events = new EventEmitter()

/** Successful reauthorization starts protection, followed by a mandatory Pelican review. */
export function clearAccountLoginGuard(projectRoot, vmId) {
  const vm = getVm(projectRoot, vmId)
  const previous = accountHealthOf(vm)
  if (previous?.status !== 'login_required') return
  // Login completion can originate outside the panel. Pin this review to the policy at login.
  let policy
  try {
    policy = readRoutingConfigFile(projectRoot)?.codex?.quota
  } catch (error) {
    if (error.cause?.code !== 'ENOENT') console.warn('[account-health] using default login protection', { vmId, code: error.cause?.code || error.name })
  }
  const quota = normalizeOpenAIQuotaPolicy(policy)
  const delay = quota.login_protection_enabled ? quota.login_protection_minutes * 60_000 : 0
  const now = Date.now()
  patchVmRecord(projectRoot, vmId, {
    account_health: {
      status: 'testing',
      trigger: 'reauthorization',
      model: previous.model || '',
      reason: delay ? `授权已恢复，保护冷却 ${quota.login_protection_minutes} 分钟后进行鹈鹕复测` : '授权已恢复，等待鹈鹕复测',
      revision: randomUUID(),
      updated_at: new Date(now).toISOString(),
      next_test_at: new Date(now + delay).toISOString(),
    },
  })
  clearEmergencyAccountGuard(vmId)
}

/** Manual/scheduled pelican results enter the same human review inbox as overload probes. */
export function requestAccountReview(projectRoot, vmId, result, { routing = {}, model = '' } = {}) {
  const vm = getVm(projectRoot, vmId)
  const config = normalizeAccountTesting(routing.codex?.account_testing)
  if (
    !vm ||
    !isCodexVm(vm) ||
    !result?.ok ||
    !config.enabled ||
    vm.maintenance || vm.account_testing_enabled === false ||
    reauthorizationProtectionUntil(vm) > Date.now() ||
    accountHealthOf(vm)?.status === 'login_required'
  )
    return null
  const state = {
    status: 'testing',
    revision: randomUUID(),
    model,
    reason: '鹈鹕结果等待人工评审',
    detected_at: new Date().toISOString(),
    next_test_at: new Date().toISOString(),
  }
  patchVmRecord(projectRoot, vmId, { account_health: state })
  events.emit('test', { projectRoot, vmId, result })
  return state
}

/** Called before retry/failover. This changes only the automatic guard, never the operator switch. */
export function observeAccountFailure(
  projectRoot,
  vmId,
  result,
  {
    routing = {},
    model = '',
    test = false,
    readVm = getVm,
    persistVm = patchVmRecord,
    notify = recordAccountAlert,
  } = {},
) {
  const kind = accountFailureKind(result)
  if (!kind) return null
  const vm = readVm(projectRoot, vmId)
  if (!vm) return null
  const previous = accountHealthOf(vm)
  if (previous?.status === 'login_required') return null
  const config = normalizeAccountTesting(routing.codex?.account_testing)
  if (
    kind === 'overloaded' &&
    (!config.enabled ||
      vm.maintenance || vm.account_testing_enabled === false ||
      previous?.trigger === 'reauthorization' ||
      (!test && ['testing', 'degraded', 'review_required'].includes(previous?.status)) ||
      (test && previous?.trigger === 'test_failure' && previous.failure_kind === kind &&
        Date.parse(previous.next_test_at || '') > Date.now()))
  )
    return null
  const failedTest = kind === 'overloaded' && test
  const state = {
    status: kind === 'login_required' ? kind : failedTest ? 'review_required' : 'testing',
    reason: kind === 'login_required' ? 'OAuth 失效，需要重新登录' : failedTest ? '上游过载（serverOverloaded），冷却后复查' : '上游过载，等待鹈鹕复查',
    trigger: failedTest ? 'test_failure' : 'upstream_failure',
    failure_kind: kind,
    revision: randomUUID(),
    model,
    detected_at: new Date().toISOString(),
    next_test_at: kind === 'overloaded' ? new Date(Date.now() + (failedTest ? config.error_retry_minutes * 60_000 : 0)).toISOString() : null,
  }
  setEmergencyAccountGuard(vmId, state)
  try {
    persistVm(projectRoot, vmId, { account_health: state })
    clearEmergencyAccountGuard(vmId)
  } finally {
    if (kind === 'login_required')
      notify(projectRoot, { type: kind, vm_id: vmId }, { cooldownMs: config.notification_cooldown_seconds * 1000 })
    // A failed probe cools down until tick(); emitting here would recursively probe.
    if (!failedTest) events.emit('test', { projectRoot, vmId })
  }
  return state
}

const errorText = (result) => String(result?.error?.message || result?.error?.code || '测试未完成').slice(0, 1000)

export class AccountHealthMonitor {
  constructor({
    projectRoot,
    config = () => ({}),
    readVm,
    listVms: list,
    writeState,
    runTest,
    saveReview,
    notifyReview,
    now = Date.now,
  } = {}) {
    this.projectRoot = projectRoot
    this.config = config
    this.readVm =
      readVm ||
      ((id) => {
        const vm = getVm(projectRoot, id)
        return vm ? { ...vm, account_health: accountHealthOf(vm) } : null
      })
    this.listVms = list || (() => listVms(projectRoot))
    this.writeState =
      writeState ||
      ((id, state) => {
        try {
          patchVmRecord(projectRoot, id, { account_health: state })
          clearEmergencyAccountGuard(id)
        } catch (error) {
          setEmergencyAccountGuard(id, {
            ...state,
            status: 'review_required',
            reason: '复查状态保存失败，保持隔离',
            next_test_at:
              state.next_test_at ||
              new Date(this.now() + normalizeAccountTesting(this.config()).error_retry_minutes * 60_000).toISOString(),
          })
          throw error
        }
      })
    this.runTest = runTest
    this.saveReview = saveReview || ((id, review) => saveAccountReview(projectRoot, id, review))
    this.notifyReview = notifyReview || ((notice) => console.info('[account-review] ready', JSON.stringify(notice)))
    this.notified = new Map()
    this.now = now
    this.running = new Set()
    this.listener = ({ projectRoot: root, vmId, result }) => {
      if (root === this.projectRoot) void this.run(vmId, result).catch((error) => this.logError(vmId, error))
    }
  }

  logError(vmId, error) {
    console.warn('[account-test] monitor failed', { vm_id: vmId, code: error?.code || error?.name || 'test_failed' })
  }

  start() {
    if (this.timer) return
    events.on('test', this.listener)
    this.timer = setInterval(() => {
      void this.tick().catch((error) => this.logError(null, error))
    }, 30_000)
    this.timer.unref()
    void this.tick().catch((error) => this.logError(null, error))
  }

  stop() {
    clearInterval(this.timer)
    this.timer = null
    events.off('test', this.listener)
  }

  async tick() {
    const config = normalizeAccountTesting(this.config())
    for (const summary of this.listVms()) {
      const vm = this.readVm(summary.id)
      const state = vm?.account_health
      if (state?.status === 'review_required' && state.review_id) {
        this.announce(vm.id, state.review_id)
        continue // Human review has no deadline and does not consume another inference.
      }
      const recovery = state?.trigger === 'reauthorization'
      if (!config.enabled && !recovery) continue
      if (
        vm?.maintenance || (!recovery && vm?.account_testing_enabled === false) ||
        !['testing', 'degraded', 'review_required'].includes(state?.status)
      )
        continue
      const next = Date.parse(state.next_test_at || '')
      if (Number.isFinite(next) && next <= this.now()) await this.run(vm.id)
    }
  }

  announce(vmId, reviewId) {
    if (this.notified.get(vmId) === reviewId) return
    try {
      this.notifyReview({ vm_id: vmId, review_id: reviewId })
      this.notified.set(vmId, reviewId)
    } catch (error) {
      this.logError(vmId, error)
    }
  }

  async run(vmId, suppliedResult = null) {
    if (this.running.has(vmId)) return
    const config = normalizeAccountTesting(this.config())
    const vm = this.readVm(vmId)
    const previous = vm?.account_health
    const recovery = previous?.trigger === 'reauthorization'
    if (
      !vm ||
      (!recovery && !config.enabled) ||
      vm.maintenance || (!recovery && vm.account_testing_enabled === false) ||
      !accountHealthBlocked(vm) ||
      previous.status === 'login_required' ||
      (recovery && Date.parse(previous.next_test_at || '') > this.now()) ||
      (previous.status === 'review_required' && previous.review_id)
    )
      return
    this.running.add(vmId)
    const revision = previous.revision
    const testModel = config.model || previous.model
    const started = this.now()
    let testResult
    let review = null
    let failure = null
    try {
      testResult =
        suppliedResult ||
        (await this.runTest(vmId, {
          model: testModel,
          prompt: config.prompt,
          reasoning_effort: config.reasoning_effort,
          max_tokens: 32768,
          assess_quality: false,
        }))
      if (!testResult?.ok && ['account_test_busy', 'pool_overloaded', 'account_cooldown', 'quota_exhausted']
        .includes(testResult?.error?.code)) return
      if (!testResult?.ok) throw new Error(errorText(testResult))
      const text = testResult.text
      if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 2 * 1024 * 1024)
        throw new Error('绘图输出为空或超过 2 MiB，待复查')
      review = {
        id: randomUUID(),
        text,
        model: testResult.model || testModel || '',
        created_at: new Date(this.now()).toISOString(),
      }
    } catch (error) {
      failure = String(error?.message || '测试失败').slice(0, 1000)
    } finally {
      this.running.delete(vmId)
    }
    // A concurrent logout or a new credential import owns its newer revision.
    const current = this.readVm(vmId)
    if (!current || current.maintenance || current.account_health?.revision !== revision) return
    if (review) {
      try {
        this.saveReview(vmId, review)
      } catch (error) {
        this.logError(vmId, error)
        failure = '评审结果保存失败，等待重试'
        review = null
      }
    }
    this.writeState(vmId, {
      ...previous,
      status: 'review_required',
      confidence: null,
      review_id: review?.id || null,
      reason: failure || '鹈鹕结果已生成，请人工评审',
      updated_at: new Date(this.now()).toISOString(),
      last_test_at: new Date(started).toISOString(),
      next_test_at: review ? null : new Date(this.now() + config.error_retry_minutes * 60_000).toISOString(),
      duration_ms: this.now() - started,
      last_test_ok: testResult?.ok === true,
    })
    if (review) this.announce(vmId, review.id)
  }
}
