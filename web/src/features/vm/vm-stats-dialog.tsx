import { useQuery } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import type { UsageAccountRow } from '@/types/panel-usage'
import { fmtNum } from '@/lib/format'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SlotIdentity } from '@/components/platform-chip'
import { vmQueryOptions } from './queries'
import { VmUsagePanel } from './usage-windows'

export function fmtTokens(n: number): string {
  return n >= 1e9
    ? `${(n / 1e9).toFixed(2)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(2)}M`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(2)}K`
        : fmtNum(n)
}
function StatsBody({ vm }: { vm: Vm }) {
  const detail = useQuery(vmQueryOptions(vm.id))
  const account = detail.data?.account || {}
  const usage = detail.data?.usage as
    | { usage_stats?: { history?: { day: string; requests: number; input_tokens: number; output_tokens: number }[] } }
    | undefined
  return (
    <div className="space-y-4">
      <VmUsagePanel vm={detail.data?.vm || vm} />
      <div className="grid grid-cols-3 gap-3 rounded-lg border p-3">
        {[
          ['请求', account.requests],
          ['输入 Token', account.tokens_in],
          ['输出 Token', account.tokens_out],
        ].map(([label, value]) => (
          <div key={String(label)}>
            <div className="text-xs text-muted-foreground">{String(label)}</div>
            <div className="font-mono text-lg">{fmtTokens(Number(value) || 0)}</div>
          </div>
        ))}
      </div>
      <table className="w-full text-right text-sm">
        <caption className="mb-2 text-left">近 30 天用量</caption>
        <thead>
          <tr>
            <th className="text-left">日期</th>
            <th>请求</th>
            <th>输入</th>
            <th>输出</th>
          </tr>
        </thead>
        <tbody>
          {(usage?.usage_stats?.history || []).map((row) => (
            <tr key={row.day}>
              <td className="text-left">{row.day}</td>
              <td>{fmtNum(row.requests)}</td>
              <td>{fmtTokens(row.input_tokens)}</td>
              <td>{fmtTokens(row.output_tokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
export function VmStatsDialog({
  vm,
  onOpenChange,
}: {
  vm: Vm | null
  accounts?: UsageAccountRow[]
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={vm !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{vm ? <SlotIdentity vm={vm} /> : null}</DialogTitle>
          <DialogDescription>账号额度与 Token 使用情况</DialogDescription>
        </DialogHeader>
        {vm ? <StatsBody vm={vm} /> : null}
      </DialogContent>
    </Dialog>
  )
}
