import type { Vm } from '@/types/panel-vm'
import { Box } from 'lucide-react'
import { cn } from '@/lib/utils'

export function RuntimeChip({
  className,
}: {
  vm: Pick<Vm, 'runtime_type'>
  className?: string
}) {
  return (
    <span
      title='Docker 容器'
      className={cn(
        'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground',
        className
      )}
    >
      <Box className='size-2.5' aria-hidden='true' />
      Docker
    </span>
  )
}
