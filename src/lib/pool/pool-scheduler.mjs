import { codexCapacityEvents, codexCapacitySnapshot, wakeOpenAIWaiter } from './openai-account-runtime.mjs'

const WAIT_TIMEOUT_MIN_MS = 1000
const WAIT_TIMEOUT_MAX_MS = 120000

export const QUEUE_MAX_MIN = 1
export const QUEUE_MAX_MAX = 999
export const SEAT_GRACE_MAX_MS = 120000
export const SEAT_BUDGET_RESERVE_MAX = 0.5
export const CIRCUIT_THRESHOLD_MAX = 20
export const CIRCUIT_OPEN_MIN_MS = 1000

export const DEFAULT_POOL_ROUTING = Object.freeze({
  strategy: 'balanced',
  queue_max: 50,
  seat_grace_ms: 30000,
  seat_budget_reserve_pct: 0.02,
  fallback_wait_timeout_ms: 30000,
  sticky_wait_timeout_ms: 45000,
  circuit_failure_threshold: 3,
  circuit_open_ms: 30000,
})

function clampNumber(value, fallback, min, max, { round = true } = {}) {
  if (value == null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const v = round ? Math.round(n) : n
  return Math.min(max, Math.max(min, v))
}

function clampWaitTimeoutMs(value, fallback) {
  return clampNumber(value, fallback, WAIT_TIMEOUT_MIN_MS, WAIT_TIMEOUT_MAX_MS)
}

/**
 * Normalize the stored `routing.pool` block. Legacy strategies (weighted
 * round-robin, round-robin, lru, fill-first) read as `balanced`; the old
 * per-account waiter cap is dropped in favor of the pool-wide `queue_max`.
 */
export function normalizePoolRouting(pool = {}) {
  const next = { ...(pool && typeof pool === 'object' ? pool : {}) }
  delete next.max_waiters_per_account
  next.strategy = next.strategy === 'fill' ? 'fill' : 'balanced'
  next.queue_max = clampNumber(next.queue_max, DEFAULT_POOL_ROUTING.queue_max, QUEUE_MAX_MIN, QUEUE_MAX_MAX)
  next.seat_grace_ms = clampNumber(next.seat_grace_ms, DEFAULT_POOL_ROUTING.seat_grace_ms, 0, SEAT_GRACE_MAX_MS)
  next.seat_budget_reserve_pct = clampNumber(
    next.seat_budget_reserve_pct,
    DEFAULT_POOL_ROUTING.seat_budget_reserve_pct,
    0,
    SEAT_BUDGET_RESERVE_MAX,
    { round: false },
  )
  next.sticky_wait_timeout_ms = clampWaitTimeoutMs(
    next.sticky_wait_timeout_ms,
    DEFAULT_POOL_ROUTING.sticky_wait_timeout_ms,
  )
  next.fallback_wait_timeout_ms = clampWaitTimeoutMs(
    next.fallback_wait_timeout_ms,
    DEFAULT_POOL_ROUTING.fallback_wait_timeout_ms,
  )
  // UnitCircuit used to read 0 / junk as its default; store that default so the
  // panel shows the value that actually runs.
  next.circuit_failure_threshold = circuitSetting(
    next.circuit_failure_threshold,
    DEFAULT_POOL_ROUTING.circuit_failure_threshold,
    1,
    CIRCUIT_THRESHOLD_MAX,
  )
  next.circuit_open_ms = circuitSetting(
    next.circuit_open_ms,
    DEFAULT_POOL_ROUTING.circuit_open_ms,
    CIRCUIT_OPEN_MIN_MS,
    Number.MAX_SAFE_INTEGER,
  )
  return next
}

function circuitSetting(value, fallback, min, max) {
  if (!Number(value)) return fallback
  return clampNumber(value, fallback, min, max)
}

export function accountIdOf(vm) {
  return vm?.id || null
}

/** Read-only panel view over Codex admission. Reservations remain owned by openai-account-runtime. */
export class PoolScheduler {
  constructor({ projectRoot, config } = {}) {
    this.projectRoot = projectRoot
    this.reloadConfig(config)
  }

  reloadConfig(config) {
    this.config = normalizePoolRouting(config)
  }

  on(event, listener) {
    codexCapacityEvents.on(event, listener)
  }

  off(event, listener) {
    codexCapacityEvents.off(event, listener)
  }

  notifyCapacity(id) {
    wakeOpenAIWaiter(id)
  }

  get vmInflight() {
    return new Map(Object.entries(this.seatSnapshot().seats).map(([id, row]) => [id, row.inflight]))
  }

  seatSnapshot() {
    return codexCapacitySnapshot()
  }

  snapshot() {
    const { seats, global_queue_depth, queue_max } = this.seatSnapshot()
    return {
      strategy: this.config.strategy,
      inflight: Object.fromEntries(Object.entries(seats).map(([id, row]) => [id, row.inflight])),
      seats,
      pool_queue: { global_queue_depth, queue_max },
    }
  }
}
