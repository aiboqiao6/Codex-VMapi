import { resetCountdown } from '@/lib/fable-status'
import { cn } from '@/lib/utils'
import { RISK_SOLID, riskFg, riskLevel } from './usage-meter'

export function AccountMiniColumn({
  w,
  now,
  neutral = false,
}: {
  w: {
    key: string
    label: string
    pct: number | null
    note: string | null
    reset: unknown
  }
  now: number
  neutral?: boolean
}) {
  if (w.key === '5h' && w.note)
    return <span title='无 5h 限制' className='text-[10.5px] text-muted-foreground'>无 5h</span>
  const reset = w.reset ? resetCountdown(w.reset, now) : null
  const tip = [
    `${w.label} ${w.pct == null ? w.note || '未探测' : `${Math.round(w.pct)}%`}`,
    reset && `${reset} 后重置`,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <span className='grid justify-items-center gap-0.5' title={tip}>
      <span
        className={cn(
          'font-mono text-[10.5px] font-semibold tabular-nums',
          w.pct == null
            ? 'text-[color:var(--text-tertiary)]'
            : !neutral && riskLevel(w.pct) !== 'ok' && riskFg(w.pct)
        )}
      >
        {w.pct == null ? '—' : Math.round(w.pct)}
      </span>
      <span className='relative h-9 w-2 overflow-hidden rounded-[3px] bg-[color:var(--track)]'>
        {w.pct == null ? null : (
          <i
            className='absolute inset-x-0 bottom-0 rounded-[2px]'
            style={{
              height: `${Math.max(w.pct, 3)}%`,
              backgroundColor: neutral
                ? 'var(--primary)'
                : RISK_SOLID[riskLevel(w.pct)],
            }}
          />
        )}
      </span>
      <span className='text-[9.5px] text-[color:var(--text-tertiary)]'>
        {w.key === 'fable' ? 'F' : w.label}
      </span>
    </span>
  )
}
