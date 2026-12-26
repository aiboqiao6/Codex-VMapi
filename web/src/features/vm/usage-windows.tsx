import type { ReactNode } from 'react'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import {
  expiresAtToMs,
  fmtResetClock,
  resetCountdown,
} from '@/lib/fable-status'
import { fmtNum, fmtUsd } from '@/lib/format'
import { cn } from '@/lib/utils'
import { vmCostLedger } from '@/lib/vm-usage'
import { useNow } from '@/hooks/use-now'
import { OpenaiQuotaActions } from '@/features/vm/openai-quota-actions'
import { riskFg, UsageMeter } from '@/features/vm/usage-meter'
import { vmWindows, type WindowReadout } from '@/features/vm/vm-rack-model'

/**
 * 请求 / 用量窗口 / 成本三块共用的行高。列表里三列并排时，
 * 5H、7D 与第三行（Fable / 总计）逐行落在同一条基线上。
 */
export const METRIC_ROW = 'h-5'

const MUTED_NUM = 'text-[color:var(--text-tertiary)]'

const WINDOW_GRID =
  'grid grid-cols-[2.25rem_minmax(2.5rem,1fr)_2.25rem_3.25rem] items-center gap-x-1'

export function AccountMetricRow({
  label,
  meter,
  value,
  detail,
  note,
  valueClassName,
  detailTitle,
  title,
}: {
  label: string
  meter: ReactNode
  value: ReactNode
  detail?: ReactNode
  note?: string | null
  valueClassName?: string
  detailTitle?: string
  title?: string
}) {
  return (
    <div
      data-account-readout='window-row'
      className={cn(WINDOW_GRID, METRIC_ROW)}
      title={title}
    >
      <span className='text-xs font-medium text-muted-foreground'>{label}</span>
      {note ? (
        <span
          className='col-span-2 truncate text-xs font-medium text-[color:var(--status-warn)]'
          title={note}
        >
          {note}
        </span>
      ) : (
        <>
          <div className='min-w-0'>{meter}</div>
          <span
            className={cn(
              'truncate text-right font-mono text-xs font-medium tabular-nums',
              valueClassName
            )}
          >
            {value}
          </span>
        </>
      )}
      <span
        className='truncate text-right font-mono text-[11px] text-muted-foreground tabular-nums'
        title={detailTitle}
      >
        {detail}
      </span>
    </div>
  )
}

function WindowRow({
  w,
  now,
  hasToken,
  quiet,
}: {
  w: WindowReadout
  now: number
  hasToken: boolean
  quiet: boolean
}) {
  // 无凭证槽没有窗口，倒计时无意义；有票才算。
  const reset = hasToken ? resetCountdown(w.reset, now) : null
  const clock =
    hasToken && expiresAtToMs(w.reset)
      ? `重置于 ${fmtResetClock(w.reset)}`
      : undefined
  const pct = w.pct
  return (
    <AccountMetricRow
      label={w.label}
      note={w.note}
      meter={
        pct == null ? (
          <div
            className='h-[5px] w-full rounded-full track-recessed'
            aria-hidden='true'
          />
        ) : (
          <UsageMeter value={pct} size='sm' ticks={false} />
        )
      }
      value={pct == null ? '—' : pct.toFixed(0) + '%'}
      valueClassName={
        pct == null ? MUTED_NUM : !quiet || pct >= 70 ? riskFg(pct) : undefined
      }
      detail={reset ?? ''}
      detailTitle={clock}
    />
  )
}

/** GPT 槽：查询 / 重置券；Claude 完整 OAuth：原生限额查询 / 重置。 */
export function VmQuotaActions({ vm }: { vm: Vm; now: number }) {
  return <OpenaiQuotaActions vm={vm} compact />
}

/**
 * 额度窗口：标签 | 占用条 | 百分比 | 重置倒计时。只回答「还能用多少」，
 * 金额与 Token 在 `VmCostLedger` 展示。未探测画「—」。
 */
export function VmUsageWindows({
  vm,
  now,
  quiet = false,
  quotaActions = false,
  className,
}: {
  vm: Vm
  /** 调用方持有时钟：机架与列表整页共用一个，不在每行各起计时器。 */
  now: number
  quiet?: boolean
  quotaActions?: boolean
  className?: string
}) {
  const hasToken = Boolean(vm.has_token)
  return (
    <div className={cn('grid min-w-0 gap-1', className)}>
      {vmWindows(vm).map((w) => (
        <WindowRow
          key={w.key}
          w={w}
          now={now}
          hasToken={hasToken}
          quiet={quiet}
        />
      ))}
      {quotaActions ? <VmQuotaActions vm={vm} now={now} /> : null}
    </div>
  )
}

// 数值列保持完整；金额与 token 靠右成组，不随容器宽度分散。
const LEDGER_GRID =
  'grid grid-cols-[2.25rem_minmax(max-content,1fr)_max-content] items-center gap-x-2 gap-y-1'

/**
 * 按 5H、7D 和累计窗口展示本地折算金额与 Token 计数。
 */
export function VmCostLedger({
  vm,
  accounts,
  className,
}: {
  vm: Vm
  accounts?: UsageAccountRow[]
  className?: string
}) {
  return (
    <AccountCostLedger
      rows={vmCostLedger(vm, accounts)}
      className={className}
    />
  )
}

export function AccountCostLedger({
  rows,
  className,
}: {
  rows: {
    key: string
    label: string
    cost: number | null
    tokens: number | null
  }[]
  className?: string
}) {
  return (
    <div
      data-account-readout='ledger'
      className={cn(LEDGER_GRID, 'min-w-0', className)}
    >
      {rows.map((r) => {
        const total = r.key === 'total'
        return (
          <div
            key={r.key}
            className={cn(
              'col-span-3 grid grid-cols-subgrid items-center',
              METRIC_ROW,
              total && 'shadow-[inset_0_1px_0_var(--hairline)]'
            )}
          >
            <span
              className={cn(
                'text-xs font-medium',
                total ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              {r.label}
            </span>
            <span
              className={cn(
                'text-right font-mono text-xs whitespace-nowrap tabular-nums',
                !r.cost
                  ? MUTED_NUM
                  : total
                    ? 'font-semibold text-foreground'
                    : 'text-foreground/80'
              )}
            >
              {r.cost == null ? '—' : fmtUsd(r.cost, 2)}
            </span>
            <span
              className={cn(
                'text-right font-mono text-xs whitespace-nowrap tabular-nums',
                r.tokens ? 'text-muted-foreground' : MUTED_NUM
              )}
            >
              {r.tokens == null ? '—' : fmtNum(r.tokens)}
              <span className={MUTED_NUM}> tok</span>
            </span>
          </div>
        )
      })}
    </div>
  )
}

const PANEL_HEAD =
  'mb-1.5 flex items-baseline justify-between gap-2 text-xs font-medium text-muted-foreground'

/** 弹窗里的用量块：左额度窗口，右成本账，行与行对齐，和列表同一套组件。 */
export function VmUsagePanel({
  vm,
  accounts,
}: {
  vm: Vm
  accounts?: UsageAccountRow[]
}) {
  const now = useNow()
  return (
    <div className='grid gap-x-5 gap-y-3 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]'>
      <div className='min-w-0'>
        <h3 className={PANEL_HEAD}>用量窗口</h3>
        <VmUsageWindows vm={vm} now={now} quotaActions />
      </div>
      <div className='min-w-0 sm:border-s sm:border-[color:var(--hairline)] sm:ps-5'>
        <h3 className={PANEL_HEAD}>
          成本
          <span className='text-[11px] font-normal text-[color:var(--text-tertiary)]'>
            官方价折算
          </span>
        </h3>
        <VmCostLedger vm={vm} accounts={accounts} />
      </div>
    </div>
  )
}
