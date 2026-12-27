import { rushEnabled } from '../pool/codex-dispatch.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { prepareBrowserEnvironment, recordBrowserLogin } from '../browser/docker-browser.mjs'
import { scheduledMinute, estimateResidentCapacity, residentMessageSchedule } from '../pool/resident-account-policy.mjs'
import { codexAccountStatus, codexSlotAllowsModel, isCodexSlotReady, isCodexSlotParked } from '../pool/codex-slot-pool.mjs'
import { activeHoursOf, evaluateActiveHours } from '../pool/active-hours.mjs'
import { normalizeOpenAIQuotaPolicy } from '../pool/openai-quota-policy.mjs'
import { queryOpenaiQuota } from '../oauth/openai-quota.mjs'
import { accountNetworkAllowed } from '../transport/account-network-hold.mjs'
import { readHostDeployment } from '../core/host-deployment.mjs'
import { nativeAccountName, nativeAccountOperationPending, NATIVE_ACCOUNT_ROLE } from '../vm/codex-account-container.mjs'
import { startSlotReady } from '../vm/slot-runtime.mjs'
import { getVm, listVms, patchVmRecord, persistVmRuntime } from '../vm/vm-registry.mjs'
import { resolveTestModels, runVmTestChat } from './vm-test-chat.mjs'

const exec = promisify(execFile)
const RECOVERIES_PER_TICK = 2
const QUOTA_SYNC_WORKERS = 2
const log = (job, vmId, error) =>
  console.warn('[resident-account]', { job, vm_id: vmId, code: error.code || error.name })

async function inspectResidents(names, run) {
  let stdout
  try {
    ({ stdout } = await run('docker', [
      'inspect', '--type', 'container', '--format', '[{{json .Name}},{{json .State}},{{json .Config.Labels}}]', ...names,
    ], { timeout: 5000, killSignal: 'SIGKILL' }))
  } catch (error) {
    const errors = error.stderr?.trim()
    // Docker returns exit 1 for a missing name but still prints the successfully inspected rows.
    if (error.code !== 1 || !errors || !errors.split('\n').every((line) =>
      /^(?:Error: |Error response from daemon: )?No such (?:object|container): /i.test(line))) throw error
    stdout = error.stdout
  }
  return new Map((stdout || '').trim().split('\n').filter(Boolean).map((line) => {
    const [name, state, labels] = JSON.parse(line)
    return [name, { state, labels }]
  }))
}

function wantsResidentContainer(vm) {
  return vm && !vm.maintenance && vm.codex_backend === 'official_native' && !vm.node_id && vm.native_handoff_required === false &&
    (vm.status === 'running' || vm.browser_environment?.state === 'ready')
}

export class ResidentAccountMonitor {
  #timers = []
  #jobs = new Set()
  #retries = new Map()
  #capacityCache = new Map()

  constructor({ root, routing, port, apiKey, requestLog, runTest = runVmTestChat }) {
    Object.assign(this, { root, routing, port, apiKey, requestLog, runTest })
  }

  start() {
    if (this.#timers.length) return
    // Re-read the interval on each tick so saved settings apply without a restart.
    let lastSync = 0
    this.#schedule('sync', 1000, () => {
      const now = Date.now()
      const interval = normalizeOpenAIQuotaPolicy(this.routing()?.codex?.quota).sync_interval_seconds * 1000
      if (lastSync && now - lastSync < interval) return
      lastSync = now
      return this.sync()
    })
    this.#schedule('messages', 10_000, () => this.sendMessages())
    this.#schedule('watchdog', 10_000, () => this.watchdog())
  }

  stop() {
    for (const timer of this.#timers.splice(0)) clearInterval(timer)
  }

  #schedule(job, interval, task) {
    const tick = async () => {
      if (this.#jobs.has(job)) return
      this.#jobs.add(job)
      try { await task() }
      catch (error) { log(job, null, error) }
      finally { this.#jobs.delete(job) }
    }
    this.#timers.push(setInterval(tick, interval).unref())
    void tick()
  }

  #accounts() {
    return listVms(this.root, this.routing()).filter((vm) => !vm.maintenance && vm.codex_backend === 'official_native' &&
      !vm.node_id && !vm.native_handoff_required && accountNetworkAllowed(this.root, vm.id))
  }

  capacity(visible, refresh = false, model = '') {
    const now = Date.now()
    const policy = this.routing()?.codex?.quota
    const eligible = visible.filter((vm) => accountNetworkAllowed(this.root, vm.id) &&
      isCodexSlotReady(vm, now, { quotaPolicy: policy }) && (rushEnabled(vm) || evaluateActiveHours(activeHoursOf(vm), now, vm.timezone).active) &&
      codexAccountStatus(vm, now, policy) === 'normal' && codexSlotAllowsModel(vm, model))
    const key = JSON.stringify([model, policy, eligible.map((vm) => vm.id).sort(), visible.map((vm) => [
      vm.id, vm.codex_dispatch, vm.max_concurrency, vm.max_rpm, vm.active_hours, vm.plan_type, vm.client_account?.plan,
      vm.chatgpt_plan_type, vm.client_account?.quota_observed_at ?? vm.codex_usage?.snapshot?.updated_at,
      vm.utilization_5h, vm.utilization_7d, vm.reset_5h, vm.reset_7d,
    ]).sort()])
    const cached = this.#capacityCache.get(key)
    if (!refresh && cached && now - cached.at < 60_000) return cached

    let usage = []
    try {
      usage = this.requestLog?.residentCapacityUsage(visible, { now, model }) || []
    } catch (error) {
      log('capacity', null, error)
    }
    const cost = usage.reduce((sum, row) => sum + row.model_cost, 0)
    const ms = usage.reduce((sum, row) => sum + row.model_ms, 0)
    const requests = usage.reduce((sum, row) => sum + row.model_requests, 0)
    const result = {
      at: now, model: model || null,
      ...estimateResidentCapacity(eligible, {
        now, policy, usage, calibrationAccounts: visible, usdPerBusyHour: ms > 0 ? cost * 3_600_000 / ms : null,
        minutesPerRequest: requests > 0 ? ms / requests / 60_000 : null,
      }),
    }
    if (this.#capacityCache.size >= 128) this.#capacityCache.clear()
    this.#capacityCache.set(key, result)
    return result
  }

  async sync({ queryQuota = queryOpenaiQuota } = {}) {
    const accounts = this.#accounts()
    const pending = accounts.values()
    await Promise.all(Array.from({ length: Math.min(QUOTA_SYNC_WORKERS, accounts.length) }, async () => {
      for (const summary of pending) {
        const id = summary.id
        try {
          if (!accountNetworkAllowed(this.root, id)) continue
          if (summary.browser_environment) recordBrowserLogin(this.root, id)
          if (!summary.has_token) continue
          const current = getVm(this.root, id)
          if (!current) continue
          const result = await queryQuota({
            projectRoot: this.root, vmId: id, policy: this.routing().codex?.quota,
            allowFetch: current.status === 'running' && current.native_handoff_required === false,
          })
          if (!result.ok && result.error !== 'native_quota_missing') log('sync', id, { code: result.error })
        } catch (error) { log('sync', id, error) }
      }
    }))
  }

  async watchdog({ platform = process.platform, run = exec, start = startSlotReady } = {}) {
    const profile = readHostDeployment(this.root)
    if (platform !== 'linux' || profile?.mode !== 'active') return
    const candidates = new Map()
    for (const summary of this.#accounts()) {
      try {
        const vm = getVm(this.root, summary.id)
        if (!wantsResidentContainer(vm) || this.#retries.get(vm.id)?.next > Date.now()) continue
        const name = nativeAccountName(vm, profile)
        if (!nativeAccountOperationPending(name)) candidates.set(name, vm.id)
      } catch (error) { log('watchdog', summary.id, error) }
    }
    if (!candidates.size) return
    const inspected = await inspectResidents(candidates.keys(), run)
    const restarts = []
    for (const [name, id] of candidates) {
      try {
        const { state, labels } = inspected.get('/' + name) || {}
        if (typeof state?.Running !== 'boolean' || labels?.['vm2api.deployment'] !== profile.namespace ||
            labels['vm2api.account'] !== id || labels['vm2api.native.role'] !== NATIVE_ACCOUNT_ROLE) continue
        const previous = this.#retries.get(id)
        if (state.Running) {
          if (previous && Date.now() - Date.parse(state.StartedAt) > 300_000) this.#retries.delete(id)
          continue
        }
        // Docker reports exit 0 after an explicit stop. Respect that intent even before vm.json is updated.
        if (!Number.isInteger(state.ExitCode) || state.ExitCode === 0 || nativeAccountOperationPending(name)) continue
        // Reinspect deferred accounts on the next tick so a manual stop wins.
        if (restarts.length >= RECOVERIES_PER_TICK) continue
        const vm = getVm(this.root, id)
        if (!wantsResidentContainer(vm) || !accountNetworkAllowed(this.root, id)) continue
        const attempts = (previous?.attempts || 0) + 1
        this.#retries.set(id, { attempts, next: Date.now() + Math.min(300_000, 10_000 * 2 ** (attempts - 1)) })
        restarts.push(this.#restart(vm, state.ExitCode, attempts, start))
      } catch (error) { log('watchdog', id, error) }
    }
    await Promise.all(restarts)
  }

  async #restart(vm, exitCode, attempts, start) {
    try {
      if (vm.browser_environment?.schema === 1) {
        await prepareBrowserEnvironment(this.root, vm, this.routing())
      } else {
        const boot = await start(vm, this.root, { routing: this.routing(), timeoutMs: 30000 })
        if (!boot?.ok) throw Object.assign(new Error('Native restart failed'), { code: boot?.code })
        if (vm.runtime) persistVmRuntime(this.root, vm.id, vm.runtime)
      }
      console.warn('[resident-account] restarted container', { vm_id: vm.id, exit_code: exitCode, attempts })
    } catch (error) { log('watchdog', vm.id, error) }
  }

  async sendMessages(now = new Date()) {
    const minute = Math.floor(now.getTime() / 60_000)
    await Promise.all(this.#accounts().map(async (summary) => {
      try {
        const schedule = residentMessageSchedule(summary)
        const at = now.getTime()
        if (!schedule?.enabled || summary.status !== 'running' ||
            !isCodexSlotReady(summary, at, { scheduledMessage: true, quotaPolicy: this.routing()?.codex?.quota }) ||
            isCodexSlotParked(summary, at, this.routing()?.codex?.quota) ||
            !scheduledMinute(schedule, now)) return
        const vm = getVm(this.root, summary.id)
        if (!vm || vm.resident_message?.minute === minute) return
        let model = schedule.model
        if (!model) {
          const catalog = await resolveTestModels({ projectRoot: this.root, vmId: vm.id, platform: 'openai' })
          model = catalog.items.find((item) => codexSlotAllowsModel(vm, item.id))?.id
        }
        const current = getVm(this.root, vm.id)
        if (!model || !residentMessageSchedule(current)?.enabled ||
            !codexSlotAllowsModel(current, model) || current.resident_message?.minute === minute) return
        let session = current.resident_message?.session_id || `resident-${vm.id}-${minute}`
        patchVmRecord(this.root, vm.id, { resident_message: { ...current.resident_message, minute, session_id: session } })
        const request = {
          projectRoot: this.root, vmId: vm.id, model, prompt: schedule.prompt,
          reasoning_effort: schedule.effort, session_id: session, previous_response_id: current.resident_message?.response_id,
          message_history: current.resident_message?.response_id ? undefined : current.resident_message?.history,
          baseUrl: `http://127.0.0.1:${this.port}`, apiKey: this.apiKey, assess_quality: false, failure_policy: 'keep',
          extraHeaders: { 'x-kin-scheduled-message': '1', 'x-kin-test-keep': '1', 'x-kin-pelican': '0' },
          signal: AbortSignal.timeout(180_000),
        }
        let responseId = request.previous_response_id ?? null
        let result = await this.runTest(request)
        let resetSession = false
        if (!result.ok && ['codex_session_missing', 'previous_response_not_found', 'response_not_portable', 'thread_not_found', 'session_not_found'].includes(result.error?.code)) {
          const latest = getVm(this.root, vm.id)
          if (latest?.resident_message?.session_id !== session || latest.resident_message.minute !== minute) return
          if (latest.maintenance || !residentMessageSchedule(latest)?.enabled) return
          resetSession = true
          session = 'resident-' + crypto.randomUUID()
          responseId = null
          patchVmRecord(this.root, vm.id, { resident_message: { minute, session_id: session, response_id: null, history: [] } })
          result = await this.runTest({ ...request, session_id: session, previous_response_id: null, message_history: undefined })
        }
        const latest = getVm(this.root, vm.id)?.resident_message
        if (latest?.session_id !== session || latest.minute !== minute) return
        const history = resetSession ? [] : [...(current.resident_message?.history || [])]
        if (result.ok) {
          history.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: schedule.prompt }] },
                       { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: (result.text || '').slice(0, 8192) }] })
        }
        patchVmRecord(this.root, vm.id, { resident_message: { minute, session_id: session, history: history.slice(-24),
          response_id: result.body?.id || responseId,
          status: result.ok ? 'sent' : result.error?.code === 'account_test_busy' ? 'skipped' : 'failed' } })
      } catch (error) { log('scheduled_message', summary.id, error) }
    }))
  }
}
