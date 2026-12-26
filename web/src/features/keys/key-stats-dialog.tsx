import { useQuery } from '@tanstack/react-query'
import type { ApiKeyItem } from '@/types/panel-keys'
import type { Vm } from '@/types/panel-vm'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { keyStatsQueryOptions } from './queries'
import { fmtTokens } from '@/features/vm/vm-stats-dialog'

function StatsBody({ item }: { item: ApiKeyItem }) {
  const q = useQuery(keyStatsQueryOptions(item.id))
  return (
    <div className="space-y-3">
      <table className="w-full text-right text-sm">
        <thead>
          <tr>
            <th className="text-left">日期</th>
            <th>请求</th>
            <th>输入 Token</th>
            <th>输出 Token</th>
          </tr>
        </thead>
        <tbody>
          {(q.data?.usage_stats?.history || []).map((row) => (
            <tr key={row.day}>
              <td className="text-left">{row.day}</td>
              <td>{row.requests}</td>
              <td>{fmtTokens(row.input_tokens)}</td>
              <td>{fmtTokens(row.output_tokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {q.error ? <p role="alert">{q.error.message}</p> : null}
    </div>
  )
}
export function KeyStatsDialog({
  item,
  onOpenChange,
}: {
  item: ApiKeyItem | null
  vms: Vm[]
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={item !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>密钥用量 · {item?.name}</DialogTitle>
          <DialogDescription>近 30 天请求与 Token</DialogDescription>
        </DialogHeader>
        {item ? <StatsBody item={item} /> : null}
      </DialogContent>
    </Dialog>
  )
}
