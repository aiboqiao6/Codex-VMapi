export type Outcome = {
  level: 'success' | 'warning' | 'info' | 'error'
  text: string
}

type SlotResult = { ok?: boolean; error?: unknown } | null | undefined

function reasonOf(value: unknown): string {
  if (!value) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const nested = rec.error
    if (nested && nested !== value) return reasonOf(nested)
    return String(rec.message || rec.code || '')
  }
  return String(value)
}

/** 绑定后网关会停调度并重载槽位；重载失败时槽位保持停调度，不能报成功。 */
export function bindOutcome(done: string, worker: SlotResult): Outcome {
  if (worker && worker.ok === false) {
    const reason = reasonOf(worker.error)
    return {
      level: 'warning',
      text: `${done}，但槽位重载失败${reason ? `（${reason}）` : ''}，该槽已停止调度，修好后需手动恢复调度`,
    }
  }
  return { level: 'success', text: done }
}

export type ProxyEditResult = {
  workers?: { vm_id: string; ok: boolean; error?: string | null }[]
  egress?: { ok?: boolean; error?: string | null } | null
  route_changed?: boolean
  core_restarted?: boolean
}

export function editOutcome(data: ProxyEditResult): Outcome {
  const problems: string[] = []
  const failed = (data.workers || []).filter((w) => !w.ok)
  if (failed.length) {
    problems.push(
      `${failed.length} 台槽位重载失败：${failed.map((w) => w.vm_id).join('、')}`
    )
  }
  if (data.egress && data.egress.ok === false) {
    const reason = reasonOf(data.egress.error)
    problems.push(`出口转发重启失败${reason ? `（${reason}）` : ''}`)
  }
  if (!problems.length) {
    return {
      level: 'success',
      text: data.core_restarted ? '已保存，节点内核已重启' : '已保存',
    }
  }
  return { level: 'warning', text: `已保存，但${problems.join('；')}` }
}

export type ProbeAllResult = {
  ok?: boolean
  error?: string
  total?: number
  results?: { ok?: boolean }[]
}

export type ProbeOneResult = {
  probe?: {
    ok?: boolean
    route_mode?: 'direct' | 'local_proxy' | 'pool_proxy'
    error?: string | null
  } | null
}

export type GeoOneResult = {
  geo?: {
    country?: string | null
    country_code?: string | null
    city?: string | null
    timezone?: string | null
  } | null
}

export function geoOneOutcome(data: GeoOneResult): Outcome {
  const geo = data.geo
  const location = [geo?.country_code || geo?.country, geo?.city]
    .filter(Boolean)
    .join(' · ')
  const text = [
    location ? `出口位置 ${location}` : '已检测',
    geo?.timezone ? `时区 ${geo.timezone}` : '',
  ]
    .filter(Boolean)
    .join('；')
  return { level: 'success', text }
}

export function probeOneOutcome(data: ProbeOneResult): Outcome {
  const probe = data.probe
  if (probe?.ok === false) {
    const reason = String(probe.error || '').trim()
    return {
      level: 'error',
      text: reason ? `测通失败：${reason}` : '测通失败',
    }
  }
  if (probe?.route_mode) {
    return {
      level: 'success',
      text: `已测通 · ${probe.route_mode === 'pool_proxy' ? '经代理池节点中转' : probe.route_mode === 'local_proxy' ? '经本机代理' : '绕过本机代理直连'}`,
    }
  }
  return { level: 'info', text: '探测完成' }
}

export function probeAllOutcome(data: ProbeAllResult): Outcome {
  if (data.ok === false) {
    if (data.error === 'probe_in_progress') {
      return { level: 'info', text: '上一轮探测还没结束，稍后刷新看结果' }
    }
    return { level: 'error', text: data.error || '探测失败' }
  }
  const rows = data.results || []
  const ok = rows.filter((r) => r.ok).length
  return {
    level: 'success',
    text: `代理探测完成 ${ok}/${data.total ?? rows.length}`,
  }
}

export function disableConfirmText(bound: number): string {
  return bound
    ? `禁用后，绑在这条代理上的 ${bound} 台槽位会全部停止调度，重新启用代理后才恢复。确认禁用？`
    : '禁用后这条代理不再接新槽位。确认禁用？'
}

export function deleteConfirmText(bound: number): string {
  return bound
    ? `删除后，绑在这条代理上的 ${bound} 台槽位会解绑并停止调度，要重新绑定代理才能恢复。确认删除？`
    : '删除这条 SOCKS5？'
}
