/**
 * Per-account usage quota tracker (SQLite-backed).
 *
 * Persistent state → `accounts` + `account_allocations` tables.
 * Transient state (inflight counters, RPM buckets) stays in memory.
 */

import { resolveStoreDb } from '../db/database.mjs'
import { AccountsRepo } from '../db/repos/accounts-repo.mjs'
import {
  applyEffectiveWindows,
  extraIsLiveOpen,
  headerHardBlocked,
  headerWindow,
  headerWindowOrEmpty,
  leftoverClearHeaderWindows,
  listQuotaFromHeaders,
  officialWindow,
  parseResetMs,
  wipeElapsedHeaderWindows,
} from './quota-window.mjs'
import { accountTierKey, isNearLimit, normalizeTiers, resolveTierPolicy } from './quota-tiers.mjs'
import { SessionLimitRegistry } from './session-limit.mjs'
import { applyVmQuotaConfig, applyVmQuotaPolicy } from './vm-quota-override.mjs'
import { isTestProbeSource } from './schedule-eligibility.mjs'
import {
  estimateRequestRisk,
  guardLargeColdEnabled,
  largeColdThresholdOf,
  resolveRequestRisk,
} from './quota-request-risk.mjs'
import {
  GATE_DRAINING,
  GATE_GATED,
  GATE_OPEN,
  gatePolicyFields,
  gateZone,
  quotaGateOf,
  worstGateZone,
} from './quota-gate.mjs'

export { estimateRequestRisk }

export class AccountQuota {
  constructor({ dataDir, db, config, accounts }) {
    this.db = resolveStoreDb({ db, dataDir })
    this.repo = new AccountsRepo(this.db)
    this.config = config?.quota || {
      safety_ratio: 0.85,
      weekly_safety_ratio: 0.8,
      block_on_5h: true,
      block_on_7d: true,
    }
    this.concurrency = config?.concurrency || { default_max_per_account: 2 }
    this.tiers = normalizeTiers(config?.tiers, this.config, this.concurrency)
    this.inflight = new Map() // accountId → count
    this.rpmBuckets = new Map() // accountId → number[] timestamps ms
    // Settled-in-band hops whose Extra reading has not yet moved.
    this.staleSettled = new Map()
    this.observedUtil = new Map()
    this.reservationBand = new Map() // accountId → boolean[] (in-band at acquire)
    this.sessions = config?.sessions instanceof SessionLimitRegistry ? config.sessions : new SessionLimitRegistry()
    // vm_id → normalized `vm.policy.quota`; vm.json is the source of truth, this is the hot-path copy.
    this.vmQuota = new Map()
    // seed accounts
    for (const a of accounts || []) this.ensure(a)
  }

  /** Kept for API compat + post-restore hook (no in-memory cache to refresh). */
  reload() {}

  /** Re-bind to a fresh DB connection (after backup restore). */
  rebind(db) {
    this.db = db
    this.repo = new AccountsRepo(db)
  }

  /**
   * Optional structured window write-through target (AccountRuntimeRepo).
   * Mirrors the 5h session window + rate-limit resets into queryable columns.
   */
  attachRuntimeRepo(runtimeRepo) {
    this.runtimeRepo = runtimeRepo || null
  }

  _writeSessionWindow(acc) {
    if (!this.runtimeRepo?.updateWindow || !acc) return
    const extra = headerWindow(acc.unified, '5h')
    const w5 = extra.utilization != null || extra.status || extra.reset ? extra : officialWindow(acc.unified, '5h')
    const endIso = w5.reset || null
    const endMs = endIso ? Date.parse(endIso) : NaN
    try {
      this.runtimeRepo.updateWindow(acc.account_id, {
        vmId: acc.vm_id || null,
        sessionWindowEnd: Number.isFinite(endMs)
          ? endMs
          : Number.isFinite(parseResetMs(endIso))
            ? parseResetMs(endIso)
            : null,
        sessionWindowStart: Number.isFinite(endMs) ? endMs - 5 * 3600_000 : null,
        sessionWindowStatus: w5.status || null,
      })
    } catch {}
  }

  ensure(account) {
    const id = account.account_id || account.account_uuid || account.id
    if (!id) return
    let acc = this.repo.get(id)
    if (!acc) {
      acc = this.repo.insert({
        account_id: id,
        vm_id: account.vm_id || null,
        email: account.email || null,
        type: account.type || 'oauth',
        max_concurrency: account.max_concurrency ?? this.defaultMax(),
        concurrency_override: account.concurrency_override ? 1 : 0,
        max_rpm: account.max_rpm ?? this.defaultRpm(),
        rpm_override: account.rpm_override ? 1 : 0,
        requests: 0,
        tokens_in: 0,
        tokens_out: 0,
        unified: {
          '5h': { utilization: 0, reset: null, status: 'active' },
          '7d': { utilization: 0, reset: null, status: 'active' },
          representative_claim: null,
          overage_status: null,
          updated_at: null,
          ...(process.env.KIN_CRS_MOCK === '1'
            ? {
                source: 'vm-oauth-usage',
                last_probe: { ok: true, source: 'vm-oauth-usage', at: new Date().toISOString() },
              }
            : {}),
        },
        last_blocked: null,
        last_error: null,
      })
    } else if ((account.vm_id && acc.vm_id !== account.vm_id) || (account.type && acc.type !== account.type)) {
      if (account.vm_id) acc.vm_id = account.vm_id
      if (account.type) acc.type = account.type
      acc = this.repo.save(acc)
    }
    return acc
  }

  recordLastProbe(accountId, probe = {}) {
    if (!accountId) return null
    const acc = this.ensure({ account_id: accountId })
    const prev = acc.last_probe || acc.unified?.last_probe || null
    if (isTestProbeSource(probe) && prev?.ok === true && !isTestProbeSource(prev)) {
      return acc
    }
    acc.last_probe = {
      at: probe.at || new Date().toISOString(),
      ok: !!probe.ok,
      source: probe.source || 'test-chat',
      error: probe.error || null,
      transport: !!probe.transport,
      status: probe.status || null,
    }
    acc.unified.last_probe = acc.last_probe
    return this.repo.save(acc)
  }

  /**
   * Pre-flight check: can this account take another request?
   * @returns {{ ok: true } | { ok: false, reason, detail }}
   */
  policyFor(acc, { tier } = {}) {
    const quotaConfig = this.quotaConfigFor(acc)
    return {
      ...applyVmQuotaPolicy(
        resolveTierPolicy(
          {
            tiers: this.tiers,
            quota: this.config,
            concurrency: this.concurrency,
          },
          acc?.unified?.account_tier || acc?.account_tier || tier,
        ),
        this.vmQuotaOverrideFor(acc),
      ),
      // evaluateAccount reads the gate from the policy, so panel and admission share one band/overshoot.
      ...gatePolicyFields(quotaConfig),
    }
  }

  /** Global `quota` block (block switches, weekly split) with the account's VM override applied. */
  quotaConfigFor(acc) {
    return applyVmQuotaConfig(this.config, this.vmQuotaOverrideFor(acc))
  }

  vmQuotaOverrideFor(acc) {
    return acc?.vm_id ? this.vmQuota.get(acc.vm_id) || null : null
  }

  /** @param {string} vmId @param {object|null} override normalized (`vmQuotaOverrideOf`) */
  setVmQuotaOverride(vmId, override) {
    if (!vmId) return
    if (override) this.vmQuota.set(vmId, override)
    else this.vmQuota.delete(vmId)
  }

  /** Replace every VM override from `listVms` summaries (boot / backup restore). */
  loadVmQuotaOverrides(vms) {
    this.vmQuota.clear()
    for (const vm of vms || []) this.setVmQuotaOverride(vm?.id, vm?.quota_override || null)
  }

  canAccept(accountId, { tier = null, requestRisk = null, quotaRequest = null } = {}) {
    const acc = this.ensure({ account_id: accountId })
    const policy = this.policyFor(acc, { tier })
    const ratio = Number(policy.limit_5h ?? policy.safety_ratio ?? this.config.safety_ratio ?? 0.85)
    const weeklyRatio = Number(
      policy.limit_7d ?? policy.weekly_safety_ratio ?? this.config.weekly_safety_ratio ?? ratio,
    )
    const warnRatio = Number(policy.warn_ratio ?? this.config.warn_ratio ?? 0.75)
    const quotaConfig = this.quotaConfigFor(acc)
    const inflight = this.inflight.get(accountId) || 0
    const gate = quotaGateOf(quotaConfig)
    const band = gate.band

    const limit = this.limitFor(acc, policy)
    if (inflight >= limit) {
      return {
        ok: false,
        reason: 'concurrency_limit',
        detail: { inflight, max: limit, source: 'gateway' },
      }
    }

    if (quotaConfig.block_on_5h && headerHardBlocked(acc.unified, '5h')) {
      const h5 = headerWindow(acc.unified, '5h')
      acc.last_blocked = { at: new Date().toISOString(), window: '5h', status: h5.status, source: 'headers' }
      this.repo.save(acc)
      return {
        ok: false,
        reason: 'quota_5h_cli',
        detail: {
          status: h5.status,
          reset: h5.reset,
          message: `Rate-limit header blocked 5h (${h5.status})`,
        },
      }
    }
    if (quotaConfig.block_on_7d && headerHardBlocked(acc.unified, '7d')) {
      const h7 = headerWindow(acc.unified, '7d')
      acc.last_blocked = { at: new Date().toISOString(), window: '7d', status: h7.status, source: 'headers' }
      this.repo.save(acc)
      return {
        ok: false,
        reason: 'quota_7d_cli',
        detail: {
          status: h7.status,
          reset: h7.reset,
          message: `Rate-limit header blocked 7d (${h7.status})`,
        },
      }
    }

    const w5 = headerWindowOrEmpty(acc.unified, '5h')
    const w7 = headerWindowOrEmpty(acc.unified, '7d')
    const u5 = asUtilRatio(w5.utilization)
    const u7 = asUtilRatio(w7.utilization)
    const z5 = quotaConfig.block_on_5h ? gateZone(u5, ratio, gate) : GATE_OPEN
    const z7 = quotaConfig.block_on_7d ? gateZone(u7, weeklyRatio, gate) : GATE_OPEN

    if (z5 === GATE_GATED) {
      acc.last_blocked = { at: new Date().toISOString(), window: '5h', utilization: u5, status: w5.status }
      this.repo.save(acc)
      return {
        ok: false,
        reason: 'quota_5h_safety',
        detail: {
          utilization: u5,
          safety_ratio: ratio,
          limit_5h: ratio,
          gate_overshoot: gate.overshoot,
          inflight,
          reset: w5.reset,
          message: `5h usage ${(u5 * 100).toFixed(1)}% ≥ safety ${(ratio * 100).toFixed(0)}% + ${(gate.overshoot * 100).toFixed(0)}% overshoot; request blocked to protect quota`,
        },
      }
    }

    if (z7 === GATE_GATED) {
      acc.last_blocked = { at: new Date().toISOString(), window: '7d', utilization: u7, status: w7.status }
      this.repo.save(acc)
      return {
        ok: false,
        reason: 'quota_7d_safety',
        detail: {
          utilization: u7,
          safety_ratio: weeklyRatio,
          weekly_safety_ratio: weeklyRatio,
          limit_7d: weeklyRatio,
          gate_overshoot: gate.overshoot,
          inflight,
          reset: w7.reset,
          message: `7d usage ${(u7 * 100).toFixed(1)}% ≥ weekly ${(weeklyRatio * 100).toFixed(0)}% + ${(gate.overshoot * 100).toFixed(0)}% overshoot; request blocked to protect weekly quota`,
        },
      }
    }

    const in5 = z5 === GATE_DRAINING
    const in7 = z7 === GATE_DRAINING
    // The header reading predates calls already in flight: near the line, one call
    // at a time. This is a wait on this account (the scheduler keeps the seat
    // here), not a reason to leave it.
    if (inflight > 0 && (in5 || in7)) {
      return {
        ok: false,
        reason: 'quota_band_inflight',
        detail: {
          window: in5 ? '5h' : '7d',
          utilization_5h: u5,
          utilization_7d: u7,
          limit_5h: ratio,
          limit_7d: weeklyRatio,
          band,
          gate_overshoot: gate.overshoot,
          inflight,
        },
      }
    }

    const rpmLimit = this.rpmLimitFor(acc, policy)
    if (rpmLimit > 0) {
      const rpm = this._rpmCount(accountId)
      if (rpm.n >= rpmLimit) {
        return {
          ok: false,
          reason: 'rpm_limit',
          detail: { current: rpm.n, max: rpmLimit, reset_at: rpm.resetAt, source: 'gateway' },
        }
      }
    }
    const stale = this.staleSettled.get(accountId) || 0
    if (guardLargeColdEnabled(quotaConfig) && (in5 || in7)) {
      const risk = resolveRequestRisk({ requestRisk, quotaRequest }, accountId, quotaConfig)
      const tooLarge = this._requestTooLargeInBand({ quotaConfig, risk, stale })
      if (tooLarge) {
        return {
          ok: false,
          reason: 'quota_guard_request_too_large',
          detail: {
            utilization_5h: u5,
            utilization_7d: u7,
            limit_5h: ratio,
            limit_7d: weeklyRatio,
            gate_overshoot: gate.overshoot,
            stale_settled: stale,
            inflight,
            estimated_prompt_tokens: risk?.estimatedPromptTokens ?? null,
            uncached_tokens: risk?.uncachedTokens ?? null,
            cold: risk?.cold ?? null,
            cold_reason: risk?.coldReason ?? null,
            reset_5h: w5.reset,
            reset_7d: w7.reset,
            message:
              '临近额度闸线，本请求预估未命中缓存过大。Near the quota safety line, this large uncached request is not eligible on this account.',
          },
        }
      }
    }

    return { ok: true, warn_5h: u5 >= warnRatio, warn_7d: u7 >= Math.min(warnRatio, weeklyRatio) }
  }
  tryAcquire(accountId, opts = {}) {
    if (!opts.skipGate) {
      const gate = this.canAccept(accountId, opts)
      if (!gate.ok) return gate
    }
    const acc = this.ensure({ account_id: accountId })
    const inflight = this.inflight.get(accountId) || 0
    const limit = this.limitFor(acc, this.policyFor(acc, { tier: opts.tier }))
    if (inflight >= limit) {
      return { ok: false, reason: 'concurrency_limit', detail: { inflight, max: limit, source: 'quota-reservation' } }
    }
    const inBand = this._drainingNow(accountId, { tier: opts.tier })
    const stack = this.reservationBand.get(accountId) || []
    stack.push(inBand)
    this.reservationBand.set(accountId, stack)
    this.inflight.set(accountId, inflight + 1)
    this._rpmTouch(accountId)
    return { ok: true }
  }

  acquire(accountId) {
    const n = (this.inflight.get(accountId) || 0) + 1
    this.inflight.set(accountId, n)
    return n
  }

  release(accountId) {
    const n = Math.max(0, (this.inflight.get(accountId) || 1) - 1)
    this.inflight.set(accountId, n)
    const stack = this.reservationBand.get(accountId)
    if (stack?.length) stack.pop()
    if (stack && !stack.length) this.reservationBand.delete(accountId)
    return n
  }

  /**
   * A hop that actually ran on an in-band account: Extra may still show the
   * previous percent, so the next large request treats the reading as stale
   * until headers/official usage move.
   */
  noteBandSettled(accountId) {
    if (!accountId) return 0
    const stack = this.reservationBand.get(accountId)
    const reservedInBand = Array.isArray(stack) ? stack.some(Boolean) : false
    if (!reservedInBand && !this._drainingNow(accountId)) return this.staleSettled.get(accountId) || 0
    const next = (this.staleSettled.get(accountId) || 0) + 1
    this.staleSettled.set(accountId, next)
    return next
  }

  /**
   * The stricter 5h/7d gate zone for this account (see quota-gate.mjs), with
   * the block switches applied. Used by the seat planner to place new devices.
   */
  gateZoneOf(accountId, { tier = null } = {}) {
    const acc = this.repo.get(accountId) || this.ensure({ account_id: accountId })
    const policy = this.policyFor(acc, { tier })
    const quotaConfig = this.quotaConfigFor(acc)
    const gate = quotaGateOf(quotaConfig)
    const ratio = Number(policy.limit_5h ?? policy.safety_ratio ?? this.config.safety_ratio ?? 0.85)
    const weeklyRatio = Number(
      policy.limit_7d ?? policy.weekly_safety_ratio ?? this.config.weekly_safety_ratio ?? ratio,
    )
    const u5 = asUtilRatio(headerWindowOrEmpty(acc.unified, '5h').utilization)
    const u7 = asUtilRatio(headerWindowOrEmpty(acc.unified, '7d').utilization)
    const z5 = quotaConfig.block_on_5h ? gateZone(u5, ratio, gate) : GATE_OPEN
    const z7 = quotaConfig.block_on_7d ? gateZone(u7, weeklyRatio, gate) : GATE_OPEN
    return worstGateZone(z5, z7)
  }

  _drainingNow(accountId, { tier = null } = {}) {
    return this.gateZoneOf(accountId, { tier }) === GATE_DRAINING
  }

  /** Called only for a draining account: a large cold (or stale-reading large) call is not taken here. */
  _requestTooLargeInBand({ quotaConfig, risk, stale }) {
    if (!guardLargeColdEnabled(quotaConfig) || !risk) return false
    const threshold = largeColdThresholdOf(quotaConfig)
    const uncached = Number(risk.uncachedTokens) || 0
    const large = risk.largeCold === true || uncached >= threshold
    if (!large) return false
    const coldLarge = risk.largeCold === true || (risk.cold !== false && uncached >= threshold)
    const staleLarge = stale > 0 && large
    return coldLarge || staleLarge
  }

  _observeUtil(accountId, { u5 = null, u7 = null, source = 'headers' } = {}) {
    if (!accountId) return
    const next5 = u5 == null ? null : asUtilRatio(u5)
    const next7 = u7 == null ? null : asUtilRatio(u7)
    const prev = this.observedUtil.get(accountId)
    this.observedUtil.set(accountId, { u5: next5, u7: next7, source })
    if (!prev) return
    const progressed =
      (next5 != null && prev.u5 != null && next5 > prev.u5 + 0.001) ||
      (next7 != null && prev.u7 != null && next7 > prev.u7 + 0.001)
    const reset =
      (next5 != null && prev.u5 != null && next5 + 0.02 < prev.u5) ||
      (next7 != null && prev.u7 != null && next7 + 0.02 < prev.u7)
    if (source === 'official' || progressed || reset) this.staleSettled.set(accountId, 0)
  }

  /**
   * Write effective 5h/7d windows back to SQLite when a reset has elapsed
   * or last_used proves a probe-source 100% is leftover from the previous window.
   */
  persistEffectiveWindows(accountId, { now = Date.now() } = {}) {
    if (!accountId) return null
    const acc = this.repo.get(accountId)
    if (!acc?.unified) return acc || null
    const backoffExpired = expireUsageProbeBackoff(acc, now)
    const lastUsedAt = this._lastUsedAt(accountId)
    const next = applyEffectiveWindows(acc.unified, {
      now,
      lastUsedAt,
      source: acc.unified.source || 'vm-oauth-usage',
    })
    const prev5 = officialWindow(acc.unified, '5h')
    const prev7 = officialWindow(acc.unified, '7d')
    const n5 = next['5h'] || {}
    const n7 = next['7d'] || {}
    const changed =
      (n5.stale &&
        (Number(prev5.utilization) !== Number(n5.utilization) ||
          String(prev5.status || '') !== String(n5.status || ''))) ||
      (n7.stale &&
        (Number(prev7.utilization) !== Number(n7.utilization) ||
          String(prev7.status || '') !== String(n7.status || '')))
    let wiped = wipeElapsedHeaderWindows(acc.unified, { now })
    const leftover = leftoverClearHeaderWindows(
      wiped.changed ? { ...acc.unified, headers: wiped.headers } : acc.unified,
      {
        now,
        lastUsedAt,
      },
    )
    if (leftover.changed) wiped = leftover
    if (!changed && !wiped.changed) {
      const healed = healOfficialOverwriteExtra(acc, accountId, this.repo)
      if (!healed) {
        if (backoffExpired) this.repo.save(acc)
        if (this.headerUnderSafety(acc)) this.clearQuotaExhaustedCooldown(accountId)
        return acc
      }
    } else {
      acc.unified = next
      if (wiped.changed) {
        if (wiped.headers) acc.unified.headers = wiped.headers
        if (wiped.oi != null) acc.unified['7d_oi'] = wiped.oi
      }
      if (changed) {
        writeOfficialWindow(acc, '5h', n5)
        writeOfficialWindow(acc, '7d', n7)
      }
      healOfficialOverwriteExtra(acc, accountId, this.repo)
    }
    acc.unified.updated_at = new Date().toISOString()
    const saved = this.repo.save(acc)
    this._writeSessionWindow(saved)
    if (this.headerUnderSafety(saved)) this.clearQuotaExhaustedCooldown(accountId)
    return saved
  }

  officialUnderSafety(acc) {
    return this.headerUnderSafety(acc)
  }

  headerUnderSafety(acc) {
    if (!acc?.unified) return false
    if (headerHardBlocked(acc.unified, '5h') || headerHardBlocked(acc.unified, '7d')) return false
    const policy = this.policyFor(acc)
    const ratio = Number(policy.limit_5h ?? policy.safety_ratio ?? 0.85)
    const weeklyRatio = Number(policy.limit_7d ?? policy.weekly_safety_ratio ?? 0.8)
    const w5 = headerWindowOrEmpty(acc.unified, '5h')
    const w7 = headerWindowOrEmpty(acc.unified, '7d')
    const u5 = officialUtilToExtra(w5.utilization) || 0
    const u7 = officialUtilToExtra(w7.utilization) || 0
    if (u5 >= 1 || u5 >= ratio) return false
    if (u7 >= 1 || u7 >= weeklyRatio) return false
    return true
  }

  clearQuotaExhaustedCooldown(accountId) {
    if (!accountId || !this.runtimeRepo) return false
    let state = null
    try {
      state = this.runtimeRepo.get?.(accountId)
    } catch {
      return false
    }
    if (!state) return false
    // Live 429 / overload columns belong to RateLimitService; passive Extra never lifts them.
    if (Number(state.rate_limit_reset_at) > Date.now() || Number(state.overload_until) > Date.now()) return false
    const reason = String(state.cooldown_reason || '')
    const quotaCool = !reason || /quota|account_quota_exhausted|rate_limited/i.test(reason)
    if (!quotaCool) return false
    if (!state.cooldown_until && !reason) return false
    try {
      this.runtimeRepo.upsert?.({
        ...state,
        status: 'ready',
        cooldown_until: null,
        cooldown_reason: null,
        rate_limit_reset_at: null,
      })
    } catch {
      return false
    }
    try {
      this.onQuotaCooldownCleared?.(accountId)
    } catch {}
    return true
  }

  _lastUsedAt(accountId) {
    try {
      const ms = Number(this.runtimeRepo?.get(accountId)?.last_used_at)
      if (Number.isFinite(ms) && ms > 0) return ms
    } catch {}
    try {
      const row = this.repo.recentAllocations(accountId, 1)?.[0]
      if (!row?.at) return null
      const parsed = Date.parse(row.at)
      return Number.isFinite(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  snapshot() {
    const def = this.tiers?.default || {}
    return {
      safety_ratio: def.limit_5h ?? def.safety_ratio ?? this.config.safety_ratio,
      weekly_safety_ratio: def.limit_7d ?? def.weekly_safety_ratio ?? this.config.weekly_safety_ratio,
      tiers: this.tiers,
      accounts: this.repo.list().map((a) => {
        const lastUsedAt = this._lastUsedAt(a.account_id)
        const official = applyEffectiveWindows(a.unified, { lastUsedAt, source: a.unified?.source })
        const listed = listQuotaFromHeaders(a.unified)
        return {
          account_id: a.account_id,
          vm_id: a.vm_id,
          email: a.email,
          inflight: this.inflight.get(a.account_id) || 0,
          max_concurrency: a.max_concurrency,
          rpm: this._rpmCount(a.account_id).n,
          max_rpm: a.max_rpm ?? 0,
          rpm_reset_at: this._rpmCount(a.account_id).resetAt,
          requests: a.requests,
          tokens_in: a.tokens_in,
          tokens_out: a.tokens_out,
          cache_read_tokens: a.cache_read_tokens || 0,
          cache_creation_tokens: a.cache_creation_tokens || 0,
          last_used_at: lastUsedAt,
          unified: {
            ...official,
            '5h': listed.utilization_5h != null || listed.status_5h ? listed['5h'] : official['5h'],
            '7d': listed.utilization_7d != null || listed.status_7d ? listed['7d'] : official['7d'],
          },
          last_blocked: a.last_blocked,
          recent_allocations: this.repo.recentAllocations(a.account_id, 5),
        }
      }),
    }
  }

  reloadConfig(config) {
    if (config?.quota) this.config = config.quota
    if (config?.concurrency) this.concurrency = config.concurrency
    this.tiers = normalizeTiers(config?.tiers, this.config, this.concurrency)
  }

  defaultMax() {
    const n = Number(
      this.concurrency?.default_max_per_account ??
        this.concurrency?.default_key_concurrency ??
        this.tiers?.default?.max_concurrency ??
        2,
    )
    return Number.isFinite(n) && n >= 0 ? n : 2
  }

  /** 0 = reject. Manual pin uses the stored cap; otherwise the live tier. */
  limitFor(acc, policy = null) {
    if (acc?.concurrency_override) {
      const n = Number(acc.max_concurrency)
      if (Number.isFinite(n) && n >= 0) return n
    }
    const fromPolicy = Number((policy || this.policyFor(acc))?.max_concurrency)
    if (Number.isFinite(fromPolicy) && fromPolicy >= 0) return fromPolicy
    const n = Number(acc?.max_concurrency)
    if (Number.isFinite(n) && n >= 0) return n
    return this.defaultMax()
  }

  defaultRpm() {
    const n = Number(this.concurrency?.default_max_rpm ?? this.tiers?.default?.max_rpm ?? 0)
    return Number.isFinite(n) && n >= 0 ? n : 0
  }

  /** 0 = unlimited. Manual pin uses the stored cap; otherwise the live tier. */
  rpmLimitFor(acc, policy = null) {
    if (acc?.rpm_override) {
      const n = Number(acc?.max_rpm)
      return Number.isFinite(n) && n >= 0 ? n : 0
    }
    const fromPolicy = Number((policy || this.policyFor(acc))?.max_rpm)
    if (Number.isFinite(fromPolicy) && fromPolicy >= 0) return fromPolicy
    return this.defaultRpm()
  }

  _rpmCount(accountId, now = Date.now()) {
    const windowMs = 60_000
    let arr = this.rpmBuckets.get(accountId) || []
    arr = arr.filter((t) => now - t < windowMs)
    this.rpmBuckets.set(accountId, arr)
    const oldest = arr.length ? arr[0] : 0
    return { n: arr.length, resetAt: oldest ? oldest + windowMs : null }
  }

  _rpmTouch(accountId, now = Date.now()) {
    const arr = this.rpmBuckets.get(accountId) || []
    arr.push(now)
    this.rpmBuckets.set(accountId, arr)
    return arr.length
  }

  rebindToVm(accountUuid, vmId, { email = null } = {}) {
    if (!accountUuid || !vmId) return null
    const acc = this.ensure({ account_id: accountUuid, vm_id: vmId, email })
    if (!acc) return null
    if (acc.vm_id !== vmId || (email && acc.email !== email)) {
      acc.vm_id = vmId
      if (email) acc.email = email
      return this.repo.save(acc)
    }
    return acc
  }

  /**
   * A successful OAuth refresh proves the grant is live.
   * Drop leftover last_probe revoke strings so the panel resyncs.
   */
  clearGrantRevokeLeftover(accountId) {
    if (!accountId) return null
    const acc = this.repo.get(accountId)
    if (!acc) return null
    const revoke = /access token has been revoked|token has been revoked|oauth_revoked/i
    const u = acc.unified || {}
    const lp = u.last_probe || acc.last_probe || null
    let changed = false
    if (lp && revoke.test(String(lp.error || lp.message || ''))) {
      acc.last_probe = { ...lp, ok: true, error: null }
      u.last_probe = acc.last_probe
      changed = true
    }
    if (!changed) return acc
    acc.unified = u
    acc.unified.updated_at = new Date().toISOString()
    return this.repo.save(acc)
  }

  setAccountTier(accountId, tier, { source = null } = {}) {
    const key = String(tier || '').toLowerCase()
    if (!accountId || (key !== 'pro' && key !== 'max')) return null
    const acc = this.repo.get(accountId)
    if (!acc) return null
    if (acc.unified?.account_tier_source === 'profile' && source !== 'profile' && source !== 'usage') return acc
    if (acc.unified?.account_tier === key && (acc.unified?.account_tier_source || null) === source) return acc
    acc.unified = acc.unified || {}
    acc.unified.account_tier = key
    acc.unified.account_tier_source = source
    acc.unified.updated_at = new Date().toISOString()
    return this.repo.save(acc)
  }

  markModelUnsupported(accountId, model, durationMs = 60 * 60_000) {
    const key = String(model || '').trim()
    if (!accountId || !key) return null
    const acc = this.repo.get(accountId)
    if (!acc) return null
    acc.unified = acc.unified || {}
    acc.unified.model_denied_until = {
      ...(acc.unified.model_denied_until || {}),
      [key]: Date.now() + durationMs,
    }
    acc.unified.updated_at = new Date().toISOString()
    return this.repo.save(acc)
  }

  clearModelUnsupported(accountId, model) {
    const key = String(model || '').trim()
    if (!accountId || !key) return null
    const acc = this.repo.get(accountId)
    if (!acc?.unified?.model_denied_until?.[key]) return acc
    const denied = { ...acc.unified.model_denied_until }
    delete denied[key]
    acc.unified.model_denied_until = denied
    acc.unified.updated_at = new Date().toISOString()
    return this.repo.save(acc)
  }

  setMaxConcurrency(accountId, n, { override = false } = {}) {
    const acc = this.ensure({ account_id: accountId })
    if (!acc) return null
    acc.max_concurrency = Math.max(0, Math.min(256, Number(n) || 0))
    acc.concurrency_override = override ? 1 : 0
    return this.repo.save(acc)
  }

  setMaxConcurrencyForVm(vmId, n) {
    const v = Math.max(0, Math.min(256, Number(n) || 0))
    const out = []
    for (const a of this.repo.list()) {
      if (a.vm_id === vmId || a.account_id === vmId) {
        a.max_concurrency = v
        out.push(this.repo.save(a))
      }
    }
    if (!out.length) out.push(this.setMaxConcurrency(vmId, v))
    return out
  }

  applyDefaultConcurrency(n, { skipIds } = {}) {
    const v = Math.max(0, Math.min(256, Number(n) || 0))
    const skip = new Set(skipIds || [])
    const out = []
    for (const a of this.repo.list()) {
      if (skip.has(a.account_id) || skip.has(a.vm_id)) continue
      a.max_concurrency = v
      out.push(this.repo.save(a))
    }
    return out
  }

  setMaxRpm(accountId, n, { override = false } = {}) {
    const acc = this.ensure({ account_id: accountId })
    if (!acc) return null
    acc.max_rpm = Math.max(0, Math.min(1e6, Number(n) || 0))
    acc.rpm_override = override ? 1 : 0
    return this.repo.save(acc)
  }

  setMaxRpmForVm(vmId, n, { override = false } = {}) {
    const v = Math.max(0, Math.min(1e6, Number(n) || 0))
    const out = []
    for (const a of this.repo.list()) {
      if (a.vm_id === vmId || a.account_id === vmId) {
        a.max_rpm = v
        if (override) a.rpm_override = 1
        out.push(this.repo.save(a))
      }
    }
    if (!out.length) out.push(this.setMaxRpm(vmId, v, { override }))
    return out
  }

  applyTierRpm(tiers, { skipIds } = {}) {
    const policies = normalizeTiers(tiers, this.config, this.concurrency)
    const skip = new Set(skipIds || [])
    const out = []
    for (const a of this.repo.list()) {
      if (skip.has(a.account_id) || skip.has(a.vm_id) || a.rpm_override) continue
      const key = accountTierKey(a)
      const v = Math.max(0, Math.min(1e6, Number(policies[key]?.max_rpm) || 0))
      if (Number(a.max_rpm) === v) continue
      a.max_rpm = v
      out.push(this.repo.save(a))
    }
    return out
  }

  applyTierConcurrency(tiers, { skipIds } = {}) {
    const policies = normalizeTiers(tiers, this.config, this.concurrency)
    const skip = new Set(skipIds || [])
    const out = []
    for (const a of this.repo.list()) {
      if (skip.has(a.account_id) || skip.has(a.vm_id) || a.concurrency_override) continue
      const key = accountTierKey(a)
      const v = Math.max(0, Math.min(256, Number(policies[key]?.max_concurrency) || 2))
      if (Number(a.max_concurrency) === v) continue
      a.max_concurrency = v
      a.concurrency_override = 0
      out.push(this.repo.save(a))
    }
    return out
  }

  nearLimit(acc) {
    return isNearLimit(acc, this.policyFor(acc))
  }
}

function normalizeHeaders(headers) {
  if (!headers) return {}
  if (typeof headers.forEach === 'function') {
    const o = {}
    headers.forEach((v, k) => {
      o[String(k).toLowerCase()] = v
    })
    return o
  }
  const o = {}
  for (const [k, v] of Object.entries(headers)) o[String(k).toLowerCase()] = v
  return o
}

function num(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Header samples are 0–1; a leftover official reading can still be 0–100. */
function asUtilRatio(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return n > 1.5 ? n / 100 : n
}

function writeHeaderWindow(acc, key, incoming = {}) {
  acc.unified.headers = acc.unified.headers || {}
  const cur = acc.unified.headers[key] || {}
  const next = {
    utilization: incoming.utilization != null ? incoming.utilization : (cur.utilization ?? null),
    reset: incoming.reset || incoming.resets_at || cur.reset || null,
    status: incoming.status || cur.status || null,
  }
  if (incoming.rate_limit_type || cur.rate_limit_type) {
    next.rate_limit_type = incoming.rate_limit_type || cur.rate_limit_type
  }
  acc.unified.headers[key] = next
}

function officialUtilToExtra(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return n > 1.5 ? n / 100 : n
}

function officialLooksLimited(window = {}) {
  const raw = window.utilization
  const ratio = officialUtilToExtra(raw)
  const percent = Number(raw) > 1.5
  if (percent && ratio != null && ratio < 1) return false
  const s = String(window.status || '').toLowerCase()
  if (s === 'rejected' || s === 'rate_limited') return true
  return ratio != null && ratio >= 1
}

function officialLooksOpen(window = {}) {
  return !officialLooksLimited(window)
}

function shouldCopyOfficialToExtra(official, extra, now = Date.now()) {
  if (!official || (official.utilization == null && !official.status && !official.reset && !official.resets_at)) {
    return false
  }
  if (extraIsLiveOpen(extra, now)) {
    if (officialLooksLimited(official)) return false
    const ou = officialUtilToExtra(official.utilization)
    const eu = Number(extra.utilization)
    if (Number.isFinite(ou) && Number.isFinite(eu) && ou <= 0.15 && eu >= 0.4) return false
    return true
  }
  const extraResetMs = parseResetMs(extra?.reset)
  const extraElapsed = Number.isFinite(extraResetMs) && extraResetMs <= now
  if (!extra || (extra.utilization == null && !extra.status && !extra.reset)) return true
  if (extraElapsed) return officialLooksOpen(official)
  if (officialLooksLimited(extra) && officialLooksOpen(official)) return true
  return false
}

/** Official /usage writes Extra only when Extra is empty, elapsed, or leftover rejected. */
function syncActiveToPassive(acc, sampledAt) {
  acc.unified.headers = acc.unified.headers || {}
  const now = Date.now()
  for (const key of ['5h', '7d']) {
    const src = acc.unified.official?.[key] || acc.unified[key]
    const extra = acc.unified.headers[key]
    const officialReset = src?.reset || src?.resets_at || null
    if (!shouldCopyOfficialToExtra(src, extra, now)) {
      if (officialReset && extra && !extra.reset) writeHeaderWindow(acc, key, { reset: officialReset })
      continue
    }
    writeHeaderWindow(acc, key, {
      utilization: officialUtilToExtra(src.utilization),
      reset: officialReset || extra?.reset || null,
      status: src.status || null,
    })
  }
  const oi = acc.unified['7d_oi']
  if (oi && (oi.utilization != null || oi.status || oi.reset)) {
    acc.unified.headers['7d_oi'] = {
      utilization: officialUtilToExtra(oi.utilization) ?? acc.unified.headers['7d_oi']?.utilization ?? null,
      reset: oi.reset || acc.unified.headers['7d_oi']?.reset || null,
      status: oi.status || acc.unified.headers['7d_oi']?.status || null,
    }
  }
  acc.unified.headers.sampled_at = sampledAt || new Date().toISOString()
}

function lastHeaderAllocation(repo, accountId) {
  const rows = repo?.recentAllocations?.(accountId, 12) || []
  return rows.find((row) => row?.source === 'headers' && row.util_5h != null) || null
}

/** Drop leftover /usage 429 flags after the backoff window. */
function expireUsageProbeBackoff(acc, now = Date.now()) {
  if (!acc?.unified) return false
  const until = Date.parse(acc.unified.usage_rate_limited_until || '')
  if (Number.isFinite(until) && until > now) return false
  let changed = false
  if (acc.unified.usage_rate_limited_until) {
    delete acc.unified.usage_rate_limited_until
    changed = true
  }
  if (acc.last_probe?.rate_limited) {
    acc.last_probe = { ...acc.last_probe, rate_limited: false }
    changed = true
  }
  if (acc.unified.last_probe?.rate_limited) {
    acc.unified.last_probe = { ...acc.unified.last_probe, rate_limited: false }
    changed = true
  }
  return changed
}

/** Undo leftover official 100% that was copied onto a still-open Extra window. */
function healOfficialOverwriteExtra(acc, accountId, repo) {
  if (!acc?.unified?.headers) return false
  const extra = acc.unified.headers['5h']
  const official = officialWindow(acc.unified, '5h')
  if (!officialLooksLimited(extra) || !officialLooksLimited(official)) return false
  if (extraIsLiveOpen(extra)) return false
  const sampled = acc.unified.headers.sampled_at
  const probeAt = acc.last_probe?.at || acc.unified.last_probe?.at
  if (sampled && probeAt) {
    const sampledMs = Date.parse(sampled)
    const probeMs = Date.parse(probeAt)
    if (Number.isFinite(sampledMs) && Number.isFinite(probeMs) && Math.abs(sampledMs - probeMs) > 5000) return false
  }
  const last = lastHeaderAllocation(repo, accountId)
  const prev = Number(last?.util_5h)
  if (!Number.isFinite(prev) || prev >= 0.95) return false
  writeHeaderWindow(acc, '5h', {
    utilization: prev,
    status: last.status_5h || 'allowed',
    reset: extra.reset || last.reset_5h || official.reset || null,
  })
  acc.unified.headers.exhausted_at = null
  return true
}

function dropElapsedReset(acc, key, incomingReset) {
  if (incomingReset) return
  const cur = acc.unified.headers?.[key]
  if (!cur?.reset) return
  const ms = parseResetMs(cur.reset)
  if (Number.isFinite(ms) && ms <= Date.now()) acc.unified.headers[key] = { ...cur, reset: null }
}

function writeOfficialWindow(acc, key, incoming = {}) {
  const next = applyOfficialWindow(incoming)
  if (!next) return
  acc.unified.official = acc.unified.official || {}
  acc.unified.official[key] = next
  acc.unified.official.updated_at = new Date().toISOString()
  acc.unified[key] = { ...next }
}

function officialOpen(window = {}) {
  return !officialLooksLimited(window)
}

function clearHeaderExhaustIfOfficialOpen(acc) {
  const headers = acc.unified.headers
  if (!headers) return
  const o5 = acc.unified.official?.['5h'] || acc.unified['5h']
  const o7 = acc.unified.official?.['7d'] || acc.unified['7d']
  if (
    officialOpen(o5) &&
    headers['5h'] &&
    ['rejected', 'rate_limited'].includes(String(headers['5h'].status || '').toLowerCase())
  ) {
    headers['5h'] = { ...headers['5h'], status: 'allowed' }
  }
  if (
    officialOpen(o7) &&
    headers['7d'] &&
    ['rejected', 'rate_limited'].includes(String(headers['7d'].status || '').toLowerCase())
  ) {
    headers['7d'] = { ...headers['7d'], status: 'allowed' }
  }
  if (officialOpen(o5) && officialOpen(o7)) headers.exhausted_at = null
}

function statusFromUtil(u) {
  const ratio = officialUtilToExtra(u) || 0
  if (ratio >= 1) return 'rate_limited'
  if (ratio >= 0.85) return 'warning'
  return 'active'
}

function windowIsFull(status, utilization) {
  const ratio = officialUtilToExtra(utilization)
  const percent = Number(utilization) > 1.5
  if (percent && ratio != null && ratio < 1) return false
  if (ratio != null && ratio >= 1) return true
  const s = String(status || '').toLowerCase()
  return s === 'rejected' || s === 'rate_limited'
}

function statusFromProbeWindow(utilization, incomingStatus) {
  const ratio = officialUtilToExtra(utilization)
  const percent = Number(utilization) > 1.5
  if (ratio != null) {
    if (ratio >= 1) return 'rejected'
    const s = String(incomingStatus || '').toLowerCase()
    if (s === 'allowed' || s === 'allowed_warning' || s === 'active') return incomingStatus
    if (percent && (s === 'rejected' || s === 'rate_limited')) return 'allowed'
    if (s === 'rejected' || s === 'rate_limited') return incomingStatus
    return statusFromUtil(ratio)
  }
  return incomingStatus || null
}

/** Official /usage overwrites the official window. Sticky 100% is cleared by reset rules. */
export function applyOfficialWindow(incoming = {}) {
  if (incoming.utilization == null && !incoming.status && !incoming.resets_at && !incoming.reset) {
    return null
  }
  const raw = incoming.utilization != null ? Number(incoming.utilization) : null
  const utilization = raw != null && Number.isFinite(raw) ? officialUtilToExtra(raw) : null
  return {
    utilization,
    reset: incoming.resets_at || incoming.reset || null,
    status: statusFromProbeWindow(raw, incoming.status) || 'allowed',
    ...(incoming.stale ? { stale: true, stale_reason: incoming.stale_reason || null } : {}),
  }
}

/** @deprecated official /usage is authoritative; kept for older tests. */
export function applyProbeWindow(existing = {}, incoming = {}) {
  return applyOfficialWindow(incoming) || existing || { utilization: 0, reset: null, status: 'active' }
}

function epochToIso(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  if (!Number.isFinite(n)) return String(v)
  const ms = n < 1e12 ? n * 1000 : n
  return new Date(ms).toISOString()
}
