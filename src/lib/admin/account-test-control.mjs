import { randomUUID } from 'node:crypto'

// Only the panel can issue a short-lived ticket for its loopback request.
// Automated probes and client-supplied diagnostic headers never grant this exception.
const manualTests = new Map()
const claimedTests = new WeakMap()

export async function withManualPelican(vmId, send) {
  const ticket = randomUUID()
  const entry = { vmId, request: null }
  manualTests.set(ticket, entry)
  try {
    return await send(ticket)
  } finally {
    manualTests.delete(ticket)
    if (entry.request) claimedTests.delete(entry.request)
  }
}

// Consume before request logging. A ticket grants one request for one account.
export function claimManualPelican(req, vmId) {
  const ticket = req.headers?.['x-kin-manual-test']
  if (!ticket) return
  delete req.headers['x-kin-manual-test']
  const entry = manualTests.get(ticket)
  if (!entry || entry.vmId !== vmId || req.apiKeyKind !== 'master' ||
      req.headers['x-kin-pelican'] !== '1' || req.headers['x-kin-scheduled-message'] === '1' ||
      req.headers['x-kin-health-real'] === '1') return
  manualTests.delete(ticket)
  entry.request = req
  claimedTests.set(req, vmId)
}

export function isManualPelican(req, vmId) {
  return !!vmId && req.apiKeyKind === 'master' && claimedTests.get(req) === vmId
}

export const ACCOUNT_TEST_PREEMPTED = Object.freeze({
  type: 'cancelled',
  code: 'account_test_preempted',
  message: '此请求已被同账号的优先测试中断',
})

/** Batch workers have their own queue. Standalone tests share one serial worker. */
export class AccountTestQueue {
  constructor() {
    this.pending = []
    this.active = new Map()
    this.messages = new Map()
    this.reservations = new Map()
  }

  inFlight(vmId) {
    return this.reservations.get(vmId) || 0
  }

  reserve(vmId) {
    this.reservations.set(vmId, this.inFlight(vmId) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = this.inFlight(vmId) - 1
      if (count > 0) this.reservations.set(vmId, count)
      else this.reservations.delete(vmId)
    }
  }

  snapshot(vmId) {
    return { running: this.active.has(vmId), queued: this.pending.filter((entry) => entry.vmId === vmId).length }
  }

  async tryRunIdle(vmId, task) {
    if (this.active.has(vmId) || this.messages.has(vmId) || this.inFlight(vmId) ||
        this.pending.some((entry) => entry.vmId === vmId)) return false
    const controller = new AbortController()
    this.messages.set(vmId, controller)
    try { return await task(controller.signal) }
    finally { this.messages.delete(vmId) }
  }

  run(vmId, task, { signal, parallel = false, batch = parallel } = {}) {
    if (!vmId || typeof task !== 'function') return Promise.reject(new TypeError('test requires an account and task'))
    if (signal?.aborted) return Promise.reject(signal.reason || new DOMException('Test cancelled', 'AbortError'))
    const previous = this.active.get(vmId)
    if (previous?.batch || (batch && previous) || this.messages.has(vmId))
      return Promise.reject(Object.assign(new Error('账号正在执行其他测试'), { code: 'account_test_busy', status: 429 }))

    return new Promise((resolve, reject) => {
      const controller = new AbortController()
      const entry = { vmId, task, controller, resolve, reject, batch, clientSignal: signal }
      const taskSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      entry.signal = taskSignal
      entry.abort = () => this.removePending(entry, signal.reason)
      if (batch) {
        this.start(entry)
        for (const pending of this.pending.filter((item) => item.vmId === vmId))
          this.removePending(pending, ACCOUNT_TEST_PREEMPTED)
        this.drain()
        return
      }
      signal?.addEventListener('abort', entry.abort, { once: true })
      this.pending.push(entry)
      this.drain()
    })
  }

  removePending(entry, reason) {
    const index = this.pending.indexOf(entry)
    if (index < 0) return
    this.pending.splice(index, 1)
    entry.clientSignal?.removeEventListener('abort', entry.abort)
    entry.reject(reason)
  }

  start(entry) {
    const { vmId } = entry
    this.active.set(vmId, entry)
    Promise.resolve()
      .then(() => entry.task(entry.signal))
      .finally(() => {
        entry.clientSignal?.removeEventListener('abort', entry.abort)
        if (this.active.get(vmId) === entry) this.active.delete(vmId)
        this.drain()
      })
      .then(entry.resolve, entry.reject)
  }

  drain() {
    if ([...this.active.values()].some((entry) => !entry.batch)) return
    const index = this.pending.findIndex((entry) => !this.active.has(entry.vmId))
    if (index >= 0) this.start(this.pending.splice(index, 1)[0])
  }
}

export const accountTests = new AccountTestQueue()
