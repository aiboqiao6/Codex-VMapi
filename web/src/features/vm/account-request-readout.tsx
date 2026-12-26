import { fmtNum } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { VmWeekOutcome } from '@/lib/vm-usage'

function CountPill({ tone, n }: { tone: 'ok' | 'bad'; n: number }) {
  return (
    <span
      className={cn(
        'inline-flex min-w-7 items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-semibold tabular-nums',
        tone === 'ok'
          ? 'bg-[color:var(--status-ok-bg)] text-[color:var(--status-ok)]'
          : 'bg-[color:var(--status-bad-bg)] text-[color:var(--status-bad)]'
      )}
    >
      {fmtNum(n)}
    </span>
  )
}

export function AccountRequestReadout({
  today,
  week,
}: {
  today: number | null
  week: VmWeekOutcome | null
}) {
  return (
    <div data-account-readout='requests' className='grid min-w-0 gap-1'>
      <div className='flex h-5 items-center gap-1.5 font-mono text-xs tabular-nums'>
        <span className='w-7 shrink-0 font-sans text-xs font-medium text-muted-foreground'>
          今日
        </span>
        <span className='font-medium'>
          {today == null || today === 0 ? '—' : fmtNum(today)}
          {today != null && today > 0 ? (
            <span className='font-normal text-muted-foreground'> req</span>
          ) : null}
        </span>
      </div>
      <div
        className='flex h-5 items-center gap-1.5'
        title='近 7 天网关日志：成功 / 失败（含流内错误）'
      >
        <span className='w-7 shrink-0 text-xs font-medium text-muted-foreground'>
          7D
        </span>
        {week ? (
          <WeekPills week={week} />
        ) : (
          <span className='text-xs text-muted-foreground'>—</span>
        )}
      </div>
    </div>
  )
}

function WeekPills({ week }: { week: VmWeekOutcome }) {
  if (!week.known) {
    return (
      <span className='text-xs text-muted-foreground'>
        {week.req > 0 ? `${fmtNum(week.req)} req · 未分类` : '—'}
      </span>
    )
  }
  return (
    <>
      <CountPill tone='ok' n={week.success} />
      <CountPill tone='bad' n={week.fail} />
    </>
  )
}
