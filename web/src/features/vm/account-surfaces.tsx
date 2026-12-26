import type { HTMLAttributes, ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type { VmColumnKey } from './use-vm-column-order'

export type AccountCardSize = 's' | 'm' | 'l'
export const ACCOUNT_CARD_HEADER =
  'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5'
export const ACCOUNT_CARD_FOOTER =
  'hairline-t flex min-h-9 min-w-0 items-center gap-2 pt-1.5 text-[11.5px] text-muted-foreground'

/** Shared density and grid tracks for OAuth accounts and API providers. */
export function AccountCardSurface({
  size,
  className,
  ...props
}: HTMLAttributes<HTMLElement> & { size: AccountCardSize }) {
  return (
    <article
      {...props}
      data-account-size={size}
      className={cn(
        'relative grid min-w-0 grid-rows-[auto_auto_1fr_auto] shadow-[inset_0_0_0_1px_var(--hairline)] transition-[background-color,box-shadow] duration-150 ease-out hover:bg-muted hover:shadow-[inset_0_0_0_1px_var(--border)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
        size === 's'
          ? "min-h-[136px] grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 rounded-[9px] px-2.5 ps-3 pt-2 pb-1.5 before:absolute before:top-2.5 before:left-0 before:h-3.5 before:w-0.5 before:rounded-r-[2px] before:bg-[color:var(--tc,transparent)] before:content-['']"
          : "grid-cols-[minmax(0,1fr)] rounded-[10px] before:absolute before:top-3 before:left-0 before:h-[18px] before:w-[3px] before:rounded-r-[2px] before:bg-[color:var(--tc,transparent)] before:content-['']",
        size === 'l'
          ? 'gap-2.5 px-3 ps-3.5 pt-3 pb-2'
          : size === 'm'
            ? 'gap-2 px-2.5 ps-3 pt-2.5 pb-1.5'
            : '',
        className
      )}
    />
  )
}

/** Both kinds use the same column order, cell padding, row outline and action alignment. */
export function AccountTableRow({
  order,
  classes,
  cells,
  actions,
  selection,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  order: readonly VmColumnKey[]
  classes: Record<VmColumnKey | 'actions', string>
  cells: Partial<Record<VmColumnKey, ReactNode>>
  actions: ReactNode
  selection?: ReactNode
}) {
  return (
    <div
      {...props}
      data-account-row
      className={cn(
        'group flex min-h-[88px] items-start border-b border-l-2 border-border/40 border-l-transparent py-2 pl-1.5 transition-colors duration-150 last:border-b-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        className
      )}
    >
      {selection ? (
        <div className='flex w-9 shrink-0 justify-center pt-1'>{selection}</div>
      ) : null}
      {order.map((key) => (
        <div
          key={key}
          data-account-cell={key}
          className={cn('px-1.5', classes[key])}
        >
          {cells[key]}
        </div>
      ))}
      <div
        className={cn(classes.actions, 'flex justify-end')}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {actions}
      </div>
    </div>
  )
}
