import { memo, type ReactNode } from 'react'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import { fmtNum, fmtUsd } from '@/lib/format'
import { poolStatus } from '@/lib/vm-status'
import { FastSwitch, RushStatus } from './codex-dispatch'
import { StatusMark } from '@/components/status-mark'
import { cn } from '@/lib/utils'
import { slotCredentialLabel } from '@/lib/vm-kind'
import { vmCostLedger } from '@/lib/vm-usage'
import {
  BLADE_STATE_CLASS,
  BladeControls,
  TierBadge,
  tierStyle,
  useOpenOnKey,
  VmSeats,
} from '@/features/vm/vm-rack-blade'
import { bladeState, vmWindows, zoneOf } from '@/features/vm/vm-rack-model'
import { ProxyNodeLabel } from '@/features/proxies/proxy-chip'
import { AccountMiniColumn } from './account-mini-column'
import { AccountCardSurface } from './account-surfaces'

const NOTE: Record<string, string> = {
  dead: '无效凭证',
  vacant: '未绑定账号',
  unprobed: '额度未探测',
}

/** 小档单元：一屏看全队。重置在竖柱悬停提示里，5H / 7D / 总计成本在总计的提示里。 */
export const VmUnit = memo(function VmUnit({
  vm,
  accounts,
  now,
  selection,
}: {
  vm: Vm
  accounts?: UsageAccountRow[]
  now: number
  selection?: ReactNode
}) {
  const open = useOpenOnKey(vm)
  const state = bladeState(vm)
  const tone = poolStatus(vm, now)
  const showStatus = tone.cls === 'quota' || ['cool', 'off', 'login_required'].includes(tone.key)
  const ledger = vmCostLedger(vm, accounts)
  const total = ledger[ledger.length - 1]
  const email = String(vm.email || '')
  return (
    <AccountCardSurface
      size='s'
      role='button'
      tabIndex={0}
      aria-label={`查看 ${vm.id} 详情`}
      style={tierStyle(vm)}
      className={cn(
        'cursor-pointer',
        BLADE_STATE_CLASS[state],
        zoneOf(vm) === 'off' && 'opacity-80'
      )}
      {...open}
    >
      <div className='col-span-2 flex min-w-0 items-center gap-1.5'>
        <span className='font-mono text-[11px] text-muted-foreground'>
          {vm.id}
        </span>
        <RushStatus vm={vm} />
        <TierBadge vm={vm} className='ms-auto h-4 px-1 text-[9.5px]' />
      </div>
      <span
        title={email || undefined}
        className={cn(
          'col-span-2 truncate text-[12.5px] font-semibold',
          !email && 'font-medium text-muted-foreground'
        )}
      >
        {slotCredentialLabel(vm, true)}
      </span>
      {state === 'live' ? (
        <span className='flex items-end gap-1.5'>
          {vmWindows(vm).map((w) => (
            <AccountMiniColumn key={w.key} w={w} now={now} />
          ))}
        </span>
      ) : (
        <span
          className={cn(
            'self-center text-[11px] text-muted-foreground',
            state === 'dead' && 'text-[color:var(--status-bad)]',
            state === 'unprobed' && 'text-[color:var(--status-caution)]'
          )}
        >
          {NOTE[state]}
        </span>
      )}
      {total.cost ? (
        <span
          className='grid gap-px self-end border-l border-[color:color-mix(in_oklch,var(--tc,var(--border))_55%,transparent)] ps-2 text-right'
          title={ledger
            .map(
              (r) => `${r.label} ${fmtUsd(r.cost, 2)} · ${fmtNum(r.tokens)} tok`
            )
            .join('\n')}
        >
          <b className='text-[13px] font-[640] tracking-[-0.015em] text-[color:var(--tf,var(--foreground))] tabular-nums'>
            {fmtUsd(total.cost, 0)}
          </b>
          <span className='font-mono text-[10.5px] text-muted-foreground tabular-nums'>
            {fmtNum(total.tokens)}
          </span>
        </span>
      ) : null}
      {vm.codex_backend === 'official_native' ? (
        <div className='col-span-2 flex min-w-0 items-center gap-2'>
          <ProxyNodeLabel vm={vm} className='overflow-hidden' />
          <FastSwitch vm={vm} />
        </div>
      ) : null}
      {showStatus ? <StatusMark className='col-span-2 justify-self-start' tone={tone} /> : null}
      <div className='hairline-t col-span-2 mt-0.5 flex items-center gap-1 pt-1 text-[10.5px] text-muted-foreground'>
        {selection}
        <VmSeats vm={vm} compact />
        <BladeControls vm={vm} />
      </div>
    </AccountCardSurface>
  )
})
