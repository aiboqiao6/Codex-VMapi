import { fmtCountdown, pct } from '@/lib/format'

export type QuotaSubject = Record<string, unknown>

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function relMs(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/** 重置/过期时间统一转 ms：秒级 epoch、毫秒 epoch、日期串都收。 */
export function expiresAtToMs(v: unknown): number {
  if (v == null || v === '') return 0
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v < 10_000_000_000 ? v * 1000 : v
  }
  const str = String(v).trim()
  if (!str) return 0
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str)
    if (!Number.isFinite(n) || n <= 0) return 0
    return n < 10_000_000_000 ? n * 1000 : n
  }
  const parsed = Date.parse(str)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 重置倒计时（分钟精度）。无重置时间返回 null（调用方不占位）；
 * 已到点但后端还没刷新窗口时返回「已过重置」。
 */
export function resetCountdown(v: unknown, now = Date.now()): string | null {
  const t = expiresAtToMs(v)
  if (!t) return null
  const left = t - now
  if (left <= 0) return '已过重置'
  return fmtCountdown(left)
}

/** 重置时刻 `MM-DD HH:mm:ss`。列表用量列要「什么时候重置」，倒计时不够。 */
export function fmtResetClock(v: unknown): string | null {
  const t = expiresAtToMs(v)
  if (!t) return null
  const d = new Date(t)
  if (!Number.isFinite(d.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** "剩 X 后重置" / "已过重置"。对齐 index.html 的 `fmtReset`。 */
export function fmtReset(v: unknown): string {
  if (!v) return ''
  const t = expiresAtToMs(v)
  if (!t) return String(v)
  const d = t - Date.now()
  return d >= 0 ? `${relMs(d)} 后重置` : '已过重置'
}

/** 用量/环形图着色阈值。对齐 index.html 的 `barColor`（100/95/85 三档）。 */
export function statusColorForPct(p: number): string {
  if (p >= 100) return 'var(--status-bad)'
  if (p >= 95) return 'var(--status-warn)'
  if (p >= 85) return 'var(--status-caution)'
  return 'var(--status-ok)'
}

export type SessionCapacity = {
  active: number
  max: number
}

export type ConcurrencyInfo = {
  max: number
  inf: number
  title: string
}

export type RpmInfo = {
  max: number
  n: number
  hot: boolean
}

export type VmCostSummary = {
  w: number
  today: number
  total: number
  req: number
  tok: number
}

/** Codex 会话上限快照（旧记录不带会话字段，返回 null）。对齐 `sessionCapOf`。 */
export function sessionCapOf(subject: QuotaSubject): SessionCapacity | null {
  const sessions = subject.sessions as
    { active?: number; max?: number } | undefined
  const max = Number(subject.session_max ?? sessions?.max ?? 0)
  if (!max) return null
  const active = Number(subject.session_active ?? sessions?.active ?? 0)
  return { active, max }
}

/** 账号 并发信息，供并发徽标渲染。对齐 `concChip`。 */
export function concInfo(
  subject: QuotaSubject,
  tiers: Record<string, { max_concurrency?: number }> | undefined
): ConcurrencyInfo {
  const max =
    num(subject.max_concurrency) ||
    defaultConc(tiers, String(subject.account_tier || ''))
  const inf = num(subject.inflight)
  const sess = sessionCapOf(subject)
  const title = `账号 ${inf}/${max}${sess ? ` · 会话 ${sess.active}/${sess.max}` : ''}`
  return { max, inf, title }
}

/** RPM 徽标信息。对齐 `rpmChip`。 */
export function rpmInfo(
  subject: QuotaSubject,
  acc?: QuotaSubject
): RpmInfo | null {
  const max = Number(acc?.max_rpm ?? subject.max_rpm ?? 0)
  const n = Number(acc?.rpm ?? subject.rpm ?? 0)
  if (!max) return null
  return { max, n, hot: n >= max }
}

/** 每档位默认并发上限。对齐 `defaultConc`。 */
export function defaultConc(
  tiers: Record<string, { max_concurrency?: number }> | undefined,
  tier?: string
): number {
  const key = tier === 'pro' || tier === 'max' ? tier : 'default'
  const n = Number(
    tiers?.[key]?.max_concurrency ?? tiers?.default?.max_concurrency
  )
  return Number.isFinite(n) && n >= 0 ? n : 2
}

/** 5h 窗口花费/请求/tokens，及今日/累计花费。对齐 `vmCost`。 */
export function vmCost(subject: QuotaSubject): VmCostSummary {
  return {
    w: num(subject.window_5h_cost),
    today: num(subject.today_cost),
    total: num(subject.total_cost),
    req: num(subject.window_5h_requests) || num(subject.today_requests),
    tok: num(subject.window_5h_tokens) || num(subject.today_tokens),
  }
}

/** 「加时用量」开关 + 利用率文案。对齐 `extraUsageText`。 */
export function extraUsageText(ex: unknown): string {
  if (!ex || typeof ex !== 'object') return '—'
  const e = ex as Record<string, unknown>
  const on = e.is_enabled ? '开' : '关'
  const u = e.utilization != null ? `${pct(e.utilization).toFixed(0)}%` : '—'
  return `${on} · ${u}${e.status ? ' · ' + String(e.status) : ''}`
}
