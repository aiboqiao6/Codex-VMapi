import type { Vm } from '@/types/panel-vm'
import { fmtNum } from '@/lib/format'
import { isCodexVm, platformLabel } from '@/lib/vm-kind'
import { accountStatus } from '@/lib/vm-status'
import { StatusMark } from '@/components/status-mark'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { VmUsagePanel } from './usage-windows'

export type VmStatusBoardProps = {
  vm: Vm
  acc: Record<string, unknown>
  today: { requests: number; input: number; output: number }
  conc: { n: number; max: number; [key: string]: unknown } | unknown
  [key: string]: unknown
}
export function VmStatusBoard({ vm, acc, today, conc }: VmStatusBoardProps) {
  const concurrency = conc as { inflight?: number; max?: number; n?: number }
  return (
    <div className='grid gap-3 lg:grid-cols-2'>
      <Card>
        <CardHeader>
          <CardTitle className='text-sm'>{platformLabel(vm)} 账号</CardTitle>
        </CardHeader>
        <CardContent className='space-y-3 text-sm'>
          <div className='flex justify-between'>
            <span>状态</span>
            <StatusMark tone={accountStatus(vm)} variant='pill' />
          </div>
          <div className='flex justify-between'>
            <span>运行方式</span>
            <span>
              独立 Docker / {isCodexVm(vm) ? '官方 Codex' : '原版 Claude CLI'}
            </span>
          </div>
          <div className='flex justify-between'>
            <span>账号并发</span>
            <span>
              {fmtNum(
                Number(
                  concurrency?.inflight ?? concurrency?.n ?? acc.inflight ?? 0
                )
              )}{' '}
              / {fmtNum(Number(concurrency?.max ?? vm.max_concurrency ?? 1))}
            </span>
          </div>
          <div className='flex justify-between'>
            <span>今日请求</span>
            <span>{fmtNum(today.requests)}</span>
          </div>
          <div className='flex justify-between'>
            <span>输入 / 输出 Token</span>
            <span>
              {fmtNum(today.input)} / {fmtNum(today.output)}
            </span>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className='text-sm'>官方额度窗口</CardTitle>
        </CardHeader>
        <CardContent>
          <VmUsagePanel vm={vm} />
        </CardContent>
      </Card>
    </div>
  )
}
