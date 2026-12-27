/**
 * Process-local OpenAI scheduling signals.
 * Failure EWMA matches codex-proxy-rs AccountFeedbackStats:
 * success/failure α=0.2, capacity reject α=0.4, 15 minute half-life.
 */

import { EventEmitter } from 'node:events'
import { accountTests } from '../admin/account-test-control.mjs'

const FAILURE_ALPHA = 0.2
const CAPACITY_ALPHA = 0.4
const FAILURE_HALF_LIFE_MS = 15 * 60 * 1000
const RPM_WINDOW_MS = 60_000

export const OPENAI_MAX_WAITERS = 100

export const codexCapacityEvents = new EventEmitter()
const slots = new Map()

export function codexCapacitySnapshot() {
  const seats = Object.create(null)
  for (const [id, slot] of slots) {
    if (slot.inFlight) seats[id] = { inflight: slot.inFlight, queue_depth: 0, conc_waiting: 0 }
  }
  for (const waiter of waiters) {
    if (!waiter.home) continue
    const row = seats[waiter.home] ??= { inflight: 0, queue_depth: 0, conc_waiting: 0 }
    row.queue_depth++
  }
  return { seats, global_queue_depth: waiters.length, queue_max: OPENAI_MAX_WAITERS }
}

const proxyInFlight = new Map()

export function openAIProxyInFlight(id) {
  return proxyInFlight.get(id) || 0
}
const waiters = []
const feedback = new Map()
// Upstream failures park a GPT account for a short, process-local window.
// This is deliberately not the operator switch, which must not be flipped by
// a transient 401/429/5xx. The hold expires on its own.
const holds = new Map()
let roundRobinCursor = 0

function slotOf(id) {
  const key = String(id || '')
  let slot = slots.get(key)
  if (!slot) {
    slot = { inFlight: 0, lastStartedAt: null, starts: [], leases: new Set() }
    slots.set(key, slot)
  }
  return slot
}

function decayedFailure(entry, now) {
  if (!entry?.updatedAt) return entry?.value || 0
  const elapsed = Math.max(0, now - entry.updatedAt)
  return entry.value * 0.5 ** (elapsed / FAILURE_HALF_LIFE_MS)
}

function recentStarts(slot, now) {
  if (!slot?.starts?.length) return 0
  slot.starts = slot.starts.filter((t) => now - t < RPM_WINDOW_MS)
  return slot.starts.length
}

export function openAIRuntimeSignals(id, now = Date.now()) {
  const key = String(id || '')
  const slot = slots.get(key)
  const entry = feedback.get(key)
  const failure = entry ? decayedFailure(entry, now) : 0
  const latency = entry?.latency
  return {
    inFlight: slot?.inFlight || 0,
    lastStartedAt: slot?.lastStartedAt ?? null,
    rpmCount: recentStarts(slot, now),
    rpmResetAt: slot?.starts?.length ? slot.starts[0] + RPM_WINDOW_MS : null,
    failureRateBps: Math.round(Math.min(1, Math.max(0, failure)) * 10_000),
    firstOutputLatencyMs: Number.isFinite(latency) && latency > 0 ? Math.round(latency) : null,
  }
}

export function openAIRuntimeSnapshot(id, now = Date.now()) {
  return openAIRuntimeSignals(id, now)
}

/** Live failure hold for a GPT account, or null once it has expired. */
export function openAIAccountHold(id, now = Date.now()) {
  const key = String(id || '')
  const hold = holds.get(key)
  if (!hold) return null
  if (hold.until <= now) {
    holds.delete(key)
    return null
  }
  return { until: hold.until, reason: hold.reason, set_at: hold.set_at }
}

/** Park an account after an uncommitted upstream failure. Longest live hold wins. */
export function holdOpenAIAccount(id, { until, reason = 'upstream_error', now = Date.now() } = {}) {
  const key = String(id || '')
  const at = Number(until) || 0
  if (!key || !(at > now)) return null
  const current = holds.get(key)
  if (current && current.until >= at) return { ...current }
  const next = { until: at, reason: String(reason || 'upstream_error'), set_at: now }
  holds.set(key, next)
  return { ...next }
}

export function clearOpenAIAccountHold(id) {
  holds.delete(String(id || ''))
}

export function readOpenAICursor() {
  return roundRobinCursor
}

export function bumpOpenAICursor() {
  roundRobinCursor += 1
  return roundRobinCursor
}

/**
 * One synchronous check-and-claim: concurrency and RPM are read and taken in
 * the same tick, so two admissions can never both see the last free seat.
 * A full account rejects diagnostics without displacing a running request.
 * Returns a lease whose release() is idempotent, or null when full.
 */
export function tryAcquireOpenAISlot(
  id,
  { concurrency = 1, maxRpm = 0, now = Date.now(), quotaPolicy = null, test = false,
    testPriority = 0, proxyId = null, onPreempt = null } = {},
) {
  // Candidate selection resolves pins against the same live policy snapshot.
  // Never replace a resolved legacy/pinned candidate cap with the global cap
  // here: doing so can sell more seats than the candidate was selected for.
  const effectiveConcurrency = Number.isFinite(Number(concurrency))
    ? Number(concurrency)
    : Number(quotaPolicy?.max_concurrency)
  const effectiveRpm = Number.isFinite(Number(maxRpm)) ? Number(maxRpm) : Number(quotaPolicy?.max_rpm)
  const cap = Number(effectiveConcurrency) > 0 ? Number(effectiveConcurrency) : 1
  const slot = slotOf(id)
  const rpm = Number(effectiveRpm) || 0
  if (recentStarts(slot, now) >= rpm && rpm > 0) return null
  if (slot.inFlight >= cap) return null

  slot.inFlight += 1
  if (proxyId) proxyInFlight.set(proxyId, openAIProxyInFlight(proxyId) + 1)
  slot.lastStartedAt = now
  slot.starts.push(now)
  const releaseTest = test ? accountTests.reserve(id) : null
  let released = false
  const lease = {
    id: String(id || ''),
    test,
    testPriority,
    onPreempt,
    release({ notify = true } = {}) {
      if (released) return
      released = true
      slot.leases.delete(lease)
      releaseTest?.()
      slot.inFlight = Math.max(0, slot.inFlight - 1)
      if (proxyId) {
        const remaining = openAIProxyInFlight(proxyId) - 1
        if (remaining > 0) proxyInFlight.set(proxyId, remaining)
        else proxyInFlight.delete(proxyId)
      }
      // A failed quota refresh did not produce usable capacity. Avoid waking another
      // waiter just to probe the same unavailable account in a tight loop.
      if (notify) wakeOpenAIWaiter(lease.id)
      codexCapacityEvents.emit('change')
    },
  }
  slot.leases.add(lease)
  codexCapacityEvents.emit('change')
  return lease
}

export function openAIWaiterCount() {
  return waiters.length
}

/** FIFO: one released seat wakes the oldest waiter. A woken waiter that still misses passes it on. */
export function wakeOpenAIWaiter(releasedId = null) {
  const targeted = releasedId ? waiters.findIndex(w => w.home === releasedId) : -1
  const index = targeted >= 0 ? targeted : waiters.findIndex(w => !w.home)
  if (index < 0) return
  const [next] = waiters.splice(index, 1)
  next?.wake()
  codexCapacityEvents.emit('change')
}

/**
 * Park until a seat frees, `deadline` passes, or `signal` aborts.
 * Resolves `{ woken }`; throws `pool_wait_queue_full` past OPENAI_MAX_WAITERS.
 */
export function waitForOpenAICapacity({ deadline, signal = null, home = null } = {}) {
  if (waiters.length >= OPENAI_MAX_WAITERS) {
    return Promise.reject(Object.assign(new Error('OpenAI pool wait queue is full'), { code: 'pool_wait_queue_full' }))
  }
  return new Promise((resolve) => {
    const entry = { home }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      const at = waiters.indexOf(entry)
      if (at >= 0) {
        waiters.splice(at, 1)
        codexCapacityEvents.emit('change')
      }
    }
    const onAbort = () => {
      cleanup()
      resolve({ woken: false, aborted: true })
    }
    entry.wake = () => {
      cleanup()
      resolve({ woken: true })
    }
    const timer = setTimeout(
      () => {
        cleanup()
        resolve({ woken: false })
      },
      Math.max(1, Number(deadline) - Date.now()),
    )
    timer.unref?.()
    waiters.push(entry)
    codexCapacityEvents.emit('change')
    if (signal?.aborted) onAbort()
    else signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export function reportOpenAIAttempt(id, kind, firstOutputMs = null, now = Date.now()) {
  const key = String(id || '')
  if (!key) return
  // A response begun before a parallel 429 is not evidence the rate limit was lifted.
  if (kind === 'succeeded' && openAIAccountHold(key, now)?.reason !== 'rate_limited') holds.delete(key)
  const entry = feedback.get(key) || { value: 0, updatedAt: null, latency: null }
  const sample = kind === 'succeeded' ? 0 : 1
  const alpha = kind === 'capacity_rejected' ? CAPACITY_ALPHA : FAILURE_ALPHA
  const decayed = decayedFailure(entry, now)
  entry.value = alpha * sample + (1 - alpha) * decayed
  entry.updatedAt = now
  const latency = Number(firstOutputMs)
  if (Number.isFinite(latency) && latency > 0) {
    entry.latency = entry.latency == null ? latency : FAILURE_ALPHA * latency + (1 - FAILURE_ALPHA) * entry.latency
  }
  feedback.set(key, entry)
}

export function resetOpenAIAccountRuntime() {
  slots.clear()
  proxyInFlight.clear()
  feedback.clear()
  holds.clear()
  for (const entry of waiters.splice(0)) entry.wake()
  roundRobinCursor = 0
}
