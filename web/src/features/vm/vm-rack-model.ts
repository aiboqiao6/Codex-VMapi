import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import { usedPctOf } from '@/lib/format'
import { vmHasQuotaWindow, windowProbed } from '@/lib/pool-quota'
import { accountCooldownTone, fleetGroup, poolStatus, type FleetGroup } from '@/lib/vm-status'
import { vmCostLedger, type VmLedgerRow } from '@/lib/vm-usage'
import { fableRow } from '@/features/vm/usage-meter'

export type VmZone =
  | 'pool'
  | 'rush'
  | 'protection'
  | 'degraded'
  | 'revoke'
  | 'maintenance'
  | 'manual'
  | 'cooldown'
  | 'quota'
  | 'restricted'
  | 'off'
  | 'none'
  | 'dead'
export type VmZoneFilter = VmZone | 'all'

export type ZoneDef = {
  key: VmZone
  label: string
  hint: string
  tone: string
  color: string
}

export const ZONES: readonly ZoneDef[] = [
  {
    key: 'pool',
    label: '正常',
    hint: '可参与调度',
    tone: 'ok',
    color: 'var(--status-ok-solid)',
  },
  {
    key: 'rush',
    label: '速刷',
    hint: '优先使用的速刷账号',
    tone: 'rush',
    color: 'var(--color-violet-500, #8b5cf6)',
  },
  {
    key: 'protection',
    label: '账号保护冷却',
    hint: '新登录或重新登录后保护三小时。5h 用量达 70% 时，重置后冷却整个下一窗口',
    tone: 'protection',
    color: 'var(--status-protection-solid)',
  },
  {
    key: 'degraded',
    label: '降智冷却',
    hint: '账号已判定为降智，暂停常规调度',
    tone: 'caution',
    color: 'var(--status-caution-solid)',
  },
  {
    key: 'revoke',
    label: '掉登录',
    hint: '需要重新授权',
    tone: 'login',
    color: 'var(--red-4)',
  },
  {
    key: 'maintenance',
    label: '维护中',
    hint: '暂停新请求、自动评测和定时消息，已有连接继续运行',
    tone: 'off',
    color: 'var(--status-none)',
  },
  {
    key: 'manual',
    label: '手动冷却',
    hint: '需手动恢复调度',
    tone: 'off',
    color: 'var(--status-none)',
  },
  {
    key: 'cooldown',
    label: '其他冷却',
    hint: '包括测试失败与上游冷却',
    tone: 'caution',
    color: 'var(--status-caution-solid)',
  },
  {
    key: 'quota',
    label: '额度耗尽',
    hint: '已到额度上限，等待对应窗口重置',
    tone: 'quota',
    color: 'var(--status-quota-solid)',
  },
  {
    key: 'restricted',
    label: '受限',
    hint: '额度或其他调度限制',
    tone: 'warn',
    color: 'var(--status-warn-solid)',
  },
  {
    key: 'dead',
    label: '异常',
    hint: '凭证异常',
    tone: 'bad',
    color: 'var(--status-bad-solid)',
  },
  {
    key: 'off',
    label: '停用',
    hint: '调度已关闭',
    tone: 'off',
    color: 'var(--status-none)',
  },
  {
    key: 'none',
    label: '待配置',
    hint: '无凭证',
    tone: 'none',
    color: 'var(--status-none)',
  },
]

export function zoneOf(vm: Vm, now = Date.now()): VmZone {
  if (vm.maintenance) return 'maintenance'
  const fleet = fleetGroup(vm, now)
  if (fleet === 'revoke') return fleet
  if (fleet === 'bad') return 'dead'
  if (fleet === 'off' || fleet === 'none') return fleet
  const cooldown = accountCooldownTone(vm, now)
  if (cooldown?.cls === 'off') return 'manual'
  if (vm.account_health?.status === 'degraded') return 'degraded'
  if (cooldown?.cls === 'protection') return 'protection'
  if (poolStatus(vm, now).cls === 'quota') return 'quota'
  if (cooldown) return 'cooldown'
  return fleet === 'pool' && vm.codex_dispatch?.rush ? 'rush' : fleet
}

export function zoneCounts(vms: Vm[], now = Date.now()): Record<VmZone, number> {
  const counts = Object.fromEntries(ZONES.map(({ key }) => [key, 0])) as Record<VmZone, number>
  for (const vm of vms) counts[zoneOf(vm, now)] += 1
  return counts
}

// ---------- 单台额度窗口 ----------

export type WindowKey = '5h' | '7d' | 'fable'

/** 只描述额度占用；费用与 token 走 `vmCostLedger`，两处不重复。 */
export type WindowReadout = {
  key: WindowKey
  label: string
  /** null = 未探测（或无凭证）；note 非空时也为 null（Fable 拒 / 满）。 */
  pct: number | null
  note: string | null
  reset: unknown
}

/** 5H → 7D → Fable。Fable 只在 Max 且有读数或明确态时出现。 */
export function vmWindows(vm: Vm): WindowReadout[] {
  const probed = (w: '5h' | '7d') =>
    vm.has_token && windowProbed(vm, w) ? usedPctOf(vm, w) : null
  const windows: WindowReadout[] = [
    {
      key: '5h',
      label: '5H',
      pct: probed('5h'),
      note: vmHasQuotaWindow(vm, '5h') ? null : '无限制',
      reset: vmHasQuotaWindow(vm, '5h') ? vm.reset_5h : null,
    },
    {
      key: '7d',
      label: '7D',
      pct: probed('7d'),
      note: null,
      reset: vm.reset_7d,
    },
  ]
  const fable = fableRow(vm)
  if (fable) {
    windows.push({
      key: 'fable',
      label: 'Fable',
      pct: fable.kind === 'bar' ? fable.pct : null,
      note: fable.kind === 'note' ? fable.text : null,
      reset: vm.reset_7d_oi,
    })
  }
  return windows
}

/**
 * 刀片主体画什么：读数表，或一句说明加一步动作。
 * `unprobed` = 有凭证但 5h / 7d 都没有实测值——画 0% 会冒充「还很空」。
 */
export type BladeState = 'live' | 'dead' | 'vacant' | 'unprobed'

export function bladeState(vm: Vm): BladeState {
  const zone = zoneOf(vm)
  if (zone === 'dead' || zone === 'revoke') return 'dead'
  if (zone === 'none' || !vm.has_token) return 'vacant'
  if (vmHasQuotaWindow(vm, '5h') && !windowProbed(vm, '5h') && !windowProbed(vm, '7d')) return 'unprobed'
  return 'live'
}

// ---------- 机架 ----------

export type RackZone = { zone: ZoneDef; vms: Vm[] }

export type Rack = {
  /** 节点 id；本机为 null。 */
  nodeId: string | null
  label: string
  zones: RackZone[]
  /** 本机架内当前可见的槽位（已应用分区筛选）。 */
  vms: Vm[]
}

/**
 * 按节点分机架，机架内按分区分段。入参应已排好序（`sortVms`），
 * 段内保持原顺序。本机架排第一，其余按标签。空机架不返回。
 */
export function buildRacks(vms: Vm[], filter: VmZoneFilter = 'all'): Rack[] {
  const byNode = new Map<string | null, Vm[]>()
  for (const vm of vms) {
    if (filter !== 'all' && zoneOf(vm) !== filter) continue
    const id = vm.node_id || null
    const list = byNode.get(id)
    if (list) list.push(vm)
    else byNode.set(id, [vm])
  }
  const racks: Rack[] = []
  for (const [nodeId, list] of byNode) {
    racks.push({
      nodeId,
      label: nodeId
        ? list.find((vm) => vm.node_name)?.node_name || nodeId
        : '本机',
      zones: ZONES.map((zone) => ({
        zone,
        vms: list.filter((vm) => zoneOf(vm) === zone.key),
      })).filter((z) => z.vms.length),
      vms: list,
    })
  }
  return racks.sort((a, b) =>
    a.nodeId === null
      ? -1
      : b.nodeId === null
        ? 1
        : a.label.localeCompare(b.label)
  )
}

export type RackTotals = {
  groups: Record<FleetGroup, number>
  seatsUsed: number
  seatsMax: number
  /** 5H / 7D / 总计，逐行与单台 `vmCostLedger` 同口径相加。 */
  ledger: VmLedgerRow[]
}

export function rackTotals(
  vms: Vm[],
  accounts?: UsageAccountRow[]
): RackTotals {
  const t: RackTotals = {
    groups: { pool: 0, restricted: 0, off: 0, none: 0, bad: 0, revoke: 0 },
    seatsUsed: 0,
    seatsMax: 0,
    ledger: [],
  }
  for (const vm of vms) {
    t.groups[fleetGroup(vm)] += 1
    if (vm.seats_max != null) {
      t.seatsUsed += Number(vm.seats_used) || 0
      t.seatsMax += Number(vm.seats_max) || 0
    }
    const rows = vmCostLedger(vm, accounts)
    t.ledger = t.ledger.length
      ? t.ledger.map((r, i) => ({
          ...r,
          cost: r.cost + rows[i].cost,
          tokens: r.tokens + rows[i].tokens,
        }))
      : rows
  }
  return t
}
