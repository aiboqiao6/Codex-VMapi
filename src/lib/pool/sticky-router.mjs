/**
 * Configurable sticky / conversation-continuity routing (SQLite-backed).
 * Binds conversation key → account/VM for the TTL window.
 */

import crypto from 'node:crypto'
import { ENVELOPE_NEEDLES, extractPrompt } from '../core/distill-detect.mjs'
import { resolveStoreDb } from '../db/database.mjs'
import { StickyRepo } from '../db/repos/sticky-repo.mjs'
import { extractCallerSession, firstUserIdentityText } from '../identity/identity-rewrite.mjs'

export const DEFAULT_STICKY_HEADER_KEYS = [
  'x-session-id',
  'x-conversation-id',
  'session-id',
  'thread-id',
]

export const DEFAULT_STICKY_BODY_KEYS = ['conversation_id', 'session_id', 'thread_id', 'prompt_cache_key']

/** Per-request ids — never use as a conversation key. */
export const EPHEMERAL_STICKY_KEYS = new Set(['x-client-request-id', 'x-request-id'])

export function normalizeStickyPlatform(platform) {
  const value = String(platform || '')
    .trim()
    .toLowerCase()
  if (value === 'openai' || value === 'gpt' || value === 'codex') return 'openai'
  return ''
}

/** Platform pools do not share a sticky row. Omitted platform keeps the legacy key. */
export function scopeStickyKey(key, platform) {
  const raw = String(key || '')
  if (!raw) return null
  const name = normalizeStickyPlatform(platform)
  if (!name) return raw
  const prefix = `p:${name}:`
  return raw.startsWith(prefix) ? raw : `${prefix}${raw}`
}

export function mergeStickyConfig(config) {
  const sticky = config?.sticky || {}
  const headerKeys = (
    Array.isArray(sticky.header_keys) && sticky.header_keys.length ? sticky.header_keys : DEFAULT_STICKY_HEADER_KEYS
  ).filter((k) => !EPHEMERAL_STICKY_KEYS.has(String(k).toLowerCase()))
  const outboundSession =
    String(sticky.outbound_session || '')
      .trim()
      .toLowerCase() === 'passthrough'
      ? 'passthrough'
      : 'rebuild'
  return {
    enabled: sticky.enabled !== false,
    mode: sticky.mode || 'conversation',
    ttl_seconds: sticky.ttl_seconds || 86400,
    header_keys: headerKeys,
    body_keys: Array.isArray(sticky.body_keys) && sticky.body_keys.length ? sticky.body_keys : DEFAULT_STICKY_BODY_KEYS,
    outbound_session: outboundSession,
  }
}

export function clientIp(req) {
  const headers = req?.headers || {}
  const xf = String(headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '')
    .split(',')[0]
    .trim()
  const raw = xf || req?.socket?.remoteAddress || req?.ip || ''
  return String(raw)
    .replace(/^::ffff:/, '')
    .slice(0, 45)
}

export function isPersistableEnvelope(body = {}, inbound = null) {
  const hay = extractPrompt(inbound || body, body).joined.toLowerCase()
  return ENVELOPE_NEEDLES.some((item) => hay.includes(String(item).toLowerCase()))
}

/** One block of the first user message, chosen by firstUserIdentityText: the
 * first one that is not pure <system-reminder>. Later blocks of the same user
 * message change every turn and must not open another VM session slot. The
 * outbound session seed picks the same block (extractFirstUserIdentity).
 */
export function firstUserFingerprint(body = {}) {
  const msgs = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : []
  const user = msgs.find((m) => String(m?.role || m?.type || '').toLowerCase() === 'user') || msgs[0]
  let text = ''
  if (user) {
    const c = user.content ?? user.text ?? user.input
    if (typeof c === 'string') text = c
    else if (Array.isArray(c)) {
      text = firstUserIdentityText(
        c.map((part) =>
          typeof part === 'string' ? part : part?.type === 'text' && typeof part.text === 'string' ? part.text : '',
        ),
      )
    }
  } else if (typeof body?.input === 'string') {
    text = body.input
  } else if (typeof body?.prompt === 'string') {
    text = body.prompt
  }
  text = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000)
  if (!text) return ''
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 24)
}

export const SHORT_PROBE_MAX_CHARS = 64

/**
 * One-shot test calls: sub2api account test, new-api channel test, verify
 * scripts. One short text user turn, no tools, any max_tokens. They carry no
 * conversation, so they must not hold a session seat or move a sticky pin.
 */
export function isShortProbeRequest(body = {}) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  if (msgs.length !== 1 || String(msgs[0]?.role || '').toLowerCase() !== 'user') return false
  const tools = body?.tools
  if (Array.isArray(tools) ? tools.length > 0 : !!tools) return false
  const content = msgs[0].content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') text += part
      else if (part?.type === 'text' && typeof part.text === 'string') text += part.text
      else return false
    }
  } else return false
  text = text.trim()
  return text.length > 0 && text.length <= SHORT_PROBE_MAX_CHARS
}

export class StickyRouter {
  constructor({ dataDir, db, config }) {
    this.db = resolveStoreDb({ db, dataDir })
    this.repo = new StickyRepo(this.db)
    this.config = mergeStickyConfig(config)
    this.repo.dropAliasKeys()
  }

  /** Kept for API compat + post-restore hook (state lives in DB). */
  reload() {}

  /** Re-bind to a fresh DB connection (after backup restore). */
  rebind(db) {
    this.db = db
    this.repo = new StickyRepo(db)
  }

  isolateKey(raw, req = null) {
    const id = req?.apiKeyRecord?.id
    if (id == null || id === '') return String(raw)
    return `k${id}:${raw}`
  }

  extractKey(req, body = {}) {
    if (!this.config.enabled) return null
    const mode = this.config.mode || 'conversation'

    if (mode === 'ip') {
      const ip = clientIp(req)
      return ip ? this.isolateKey(`ip:${ip}`, req) : null
    }
    if (mode === 'session') {
      const id = req?.apiKeyRecord?.id
      if (id != null && id !== '') return `k${id}:login`
      const auth = String(req?.headers?.authorization || req?.headers?.['x-api-key'] || '').trim()
      if (auth) {
        return this.isolateKey(`login:${crypto.createHash('sha256').update(auth).digest('hex').slice(0, 24)}`, req)
      }
      const ip = clientIp(req)
      return ip ? this.isolateKey(`ip:${ip}`, req) : null
    }

    if (isPersistableEnvelope(body)) {
      const id = req?.apiKeyRecord?.id
      if (id != null && id !== '') return `k${id}:envelope`
    }

    const caller = extractCallerSession({ inbound: body, body, headers: req?.headers || {} })
    if (caller && !EPHEMERAL_STICKY_KEYS.has(String(caller).toLowerCase())) {
      return this.isolateKey(caller, req)
    }
    for (const k of this.config.header_keys || []) {
      const key = String(k).toLowerCase()
      if (EPHEMERAL_STICKY_KEYS.has(key)) continue
      const v = req?.headers?.[key] || req?.headers?.[k]
      if (v) return this.isolateKey(String(v), req)
    }
    for (const k of this.config.body_keys || []) {
      if (body?.[k]) return this.isolateKey(String(body[k]), req)
    }
    const fp = firstUserFingerprint(body)
    if (fp) return this.isolateKey(`ch:${fp}`, req)
    return null
  }

  /** Ordered aliases for one logical conversation. Each caller session keeps its own key.
   * A child does not reuse the parent key or a device-wide fam slot.
   */
  collectPoolKeys(req, body = {}, opts = {}) {
    if (!this.config.enabled) return []
    const keys = []
    const platform = normalizeStickyPlatform(opts?.platform)
    const add = (key) => {
      const scoped = scopeStickyKey(key, platform)
      if (scoped && !keys.includes(scoped)) keys.push(scoped)
    }
    const caller = extractCallerSession({ inbound: body, body, headers: req?.headers || {} })
    if (caller && !EPHEMERAL_STICKY_KEYS.has(String(caller).toLowerCase())) {
      add(this.isolateKey(caller, req))
      return keys
    }
    const mode = this.config.mode || 'conversation'
    if (mode === 'conversation' && isPersistableEnvelope(body)) {
      const id = req?.apiKeyRecord?.id
      if (id != null && id !== '') add(`k${id}:envelope`)
      if (keys.length) return keys
    }
    const fingerprint = firstUserFingerprint(body)
    if (fingerprint) add(this.isolateKey(`ch:${fingerprint}`, req))
    return keys
  }

  extractPoolKey(req, body = {}, opts = {}) {
    const keys = this.collectPoolKeys(req, body, opts)
    const bound = keys.find((key) => this.resolve(key))
    if (bound) return bound
    return keys[0] || null
  }

  /** @returns {{ accountId: string, vmId: string } | null } */
  resolve(key) {
    if (!key || !this.config.enabled) return null
    this._purge()
    const ent = this.repo.get(key)
    if (!ent) return null
    if (Date.now() > ent.expires_at) {
      this.repo.remove(key)
      return null
    }
    return {
      accountId: ent.account_id,
      vmId: ent.vm_id,
      sessionId: ent.session_id || null,
      generation: Number(ent.generation) || 0,
      slotIndex: ent.slot_index == null ? null : Number(ent.slot_index),
      key,
    }
  }

  bind(
    key,
    { accountId, vmId, sessionId = null, deviceId = null, slotIndex = null } = {},
    { countHit = true, ifGeneration = null, replaceSession = false, clearSlot = false, migrateFrom = null } = {},
  ) {
    if (!key || !this.config.enabled) return false
    const ttl = (this.config.ttl_seconds || 86400) * 1000
    const prev = this.repo.get(key) || {}
    const prevGeneration = Number(prev.generation) || 0
    if (ifGeneration != null && prevGeneration !== Number(ifGeneration)) return false
    const vmChanged = !!(prev.vm_id && vmId && prev.vm_id !== vmId)
    const accountChanged = !!(prev.account_id && accountId && prev.account_id !== accountId)
    // A late completion must never move a newer conversation binding.
    if (migrateFrom && (migrateFrom.vmId !== prev.vm_id || migrateFrom.accountId !== prev.account_id ||
        migrateFrom.sessionId !== (prev.session_id || null) || migrateFrom.generation !== prevGeneration)) return false
    const locked = vmChanged && accountChanged && !migrateFrom
    const nextAccount = locked ? prev.account_id : accountId
    const nextVm = locked ? prev.vm_id : vmId
    const nextSlot = locked
      ? (prev.slot_index ?? null)
      : clearSlot
        ? null
        : slotIndex == null
          ? (prev.slot_index ?? null)
          : Number(slotIndex)
    const changed = !!(
      prev.vm_id &&
      (nextAccount !== prev.account_id || nextVm !== prev.vm_id || (slotIndex != null && nextSlot !== prev.slot_index))
    )
    const generation = prev.vm_id ? (changed ? prevGeneration + 1 : prevGeneration || 1) : 1
    const sameVm = !!(prev.vm_id && nextVm && prev.vm_id === nextVm)
    const nextSessionId = locked
      ? prev.session_id || sessionId || null
      : replaceSession || migrateFrom
        ? sessionId || null
        : sameVm
          ? prev.session_id || sessionId || null
          : sessionId || prev.session_id || null
    const device = String(deviceId || '').trim()
    this.repo.upsert(key, {
      account_id: nextAccount,
      vm_id: nextVm,
      session_id: nextSessionId,
      device_id: device || null,
      bound_at: Date.now(),
      expires_at: Date.now() + ttl,
      hits: (prev.hits || 0) + (countHit ? 1 : 0),
      generation,
      slot_index: nextSlot,
    })
    return true
  }

  unbind(key) {
    if (!key) return
    this.repo.remove(key)
  }

  unbindByAccount({ accountId = null, vmId = null } = {}) {
    return this.repo.removeByAccount({ accountId, vmId })
  }

  /** Live keys pinned to this account or VM, so their windows leave with them. */
  boundKeys({ accountId = null, vmId = null } = {}) {
    if (!accountId && !vmId) return []
    this._purge()
    return Object.entries(this.repo.all() || {})
      .filter(([, ent]) => (accountId && ent?.account_id === accountId) || (vmId && ent?.vm_id === vmId))
      .map(([key, ent]) => ({ key, accountId: ent.account_id, vmId: ent.vm_id }))
  }

  _purge() {
    this.repo.purgeExpired(Date.now())
  }

  stats() {
    this._purge()
    const sessions = this.repo.all()
    const list = Object.values(sessions || {})
    return {
      enabled: !!this.config.enabled,
      mode: this.config.mode,
      active_sessions: Object.keys(sessions).length,
      total_hits: list.reduce((n, s) => n + (Number(s.hits) || 0), 0),
      sessions,
    }
  }

  reloadConfig(config) {
    this.config = mergeStickyConfig(config)
  }
}
