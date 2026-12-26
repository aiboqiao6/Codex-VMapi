import { useState, type ReactNode } from 'react'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  LayoutGrid,
  List,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useNow } from '@/hooks/use-now'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { AccountEntry } from './account-inventory-model'
import { FleetPulse } from './fleet-pulse'
import { VmBlade } from './vm-rack-blade'
import { ZONES, zoneOf, type VmZone, type VmZoneFilter } from './vm-rack-model'
import { VmUnit } from './vm-rack-unit'
import { sortVms, VmTable, type VmSortKey } from './vm-table'

function readPref<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T
): T {
  try {
    const value = localStorage.getItem(key)
    return allowed.includes(value as T) ? (value as T) : fallback
  } catch {
    return fallback
  }
}
function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* Keep the in-memory preference when storage is unavailable. */
  }
}

/** Original rack, quota readouts, state groups and table share the existing account actions. */
export function AccountContainers({
  entries,
  accounts,
  renderSelection,
  toolbar,
}: {
  entries: AccountEntry[]
  accounts?: UsageAccountRow[]
  toolbar?: ReactNode
  renderSelection?: (vm: Vm) => ReactNode
}) {
  const [filter, setFilter] = useState<VmZoneFilter>('all')
  const [sort, setSort] = useState<VmSortKey>('status')
  const [dir, setDir] = useState<'asc' | 'desc'>('asc')
  const [view, setView] = useState(() =>
    readPref('vm-list-view', ['grid', 'list'] as const, 'grid')
  )
  const [size, setSize] = useState(() =>
    readPref('vm-rack-size', ['s', 'm', 'l'] as const, 'l')
  )
  const now = useNow(60_000)
  const vms = entries.flatMap((entry) =>
    entry.kind === 'account' ? [entry.vm] : []
  )
  const nativeList = sortVms(vms, sort, dir, accounts)
  const byCategory = new Map<VmZone, Vm[]>()
  for (const vm of nativeList) {
    const category = zoneOf(vm, now)
    if (filter !== 'all' && filter !== category) continue
    const rows = byCategory.get(category)
    if (rows) rows.push(vm)
    else byCategory.set(category, [vm])
  }
  const stateGroups = ZONES.map((group) => ({
    id: group.key,
    label: group.label,
    color: group.color,
    vms: byCategory.get(group.key) || [],
  }))
    .filter((group) => group.vms.length)
  const minWidth = { s: '168px', m: '300px', l: '380px' }[size]
  return (
    <section aria-label='账号状态列表' className='min-w-0 space-y-3'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        {toolbar}
        <div className='flex flex-wrap items-center gap-2'>
          <Select
            value={sort}
            onValueChange={(next) => {
              setSort(next as VmSortKey)
              setDir(next === 'name' ? 'asc' : 'desc')
            }}
          >
            <SelectTrigger size='sm' className='w-28' aria-label='排序字段'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(
                [
                  ['status', '状态'],
                  ['name', '名称'],
                  ['remain', '5H 剩余'],
                  ['today', '今日请求'],
                  ['cost7', '7D 用量'],
                  ['total', '总计用量'],
                  ['cache', '缓存命中'],
                ] as const
              ).map(([key, label]) => (
                <SelectItem key={key} value={key}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            size='sm'
            variant='outline'
            aria-label={
              dir === 'asc' ? '当前升序，切到降序' : '当前降序，切到升序'
            }
            onClick={() => setDir(dir === 'asc' ? 'desc' : 'asc')}
          >
            {dir === 'asc' ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}
          </Button>
          {view === 'grid' ? (
            <div
              role='group'
              aria-label='卡片大小'
              className='inline-flex gap-0.5 rounded-lg bg-muted p-0.5'
            >
              {(
                [
                  ['s', '小'],
                  ['m', '中'],
                  ['l', '大'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type='button'
                  aria-pressed={size === key}
                  onClick={() => {
                    setSize(key)
                    writePref('vm-rack-size', key)
                  }}
                  className={cn(
                    'h-7 min-w-8 rounded-md px-2 text-xs font-medium text-muted-foreground hover:text-foreground',
                    size === key && 'bg-card text-foreground shadow-sm'
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
          <Button
            size='sm'
            variant={view === 'list' ? 'default' : 'outline'}
            aria-label='列表视图'
            aria-pressed={view === 'list'}
            onClick={() => {
              setView('list')
              writePref('vm-list-view', 'list')
            }}
          >
            <List />
          </Button>
          <Button
            size='sm'
            variant={view === 'grid' ? 'default' : 'outline'}
            aria-label='网格视图'
            aria-pressed={view === 'grid'}
            onClick={() => {
              setView('grid')
              writePref('vm-list-view', 'grid')
            }}
          >
            <LayoutGrid />
          </Button>
        </div>
      </div>
      <FleetPulse
        vms={vms}
        accounts={accounts}
        now={now}
        filter={filter}
        onFilter={setFilter}
      />
      {view === 'list' && stateGroups.length ? (
        <VmTable
          vms={nativeList}
          groups={stateGroups}
          accounts={accounts}
          renderSelection={renderSelection}
        />
      ) : null}
      {view === 'grid' &&
        stateGroups.map((group) => (
          <section
            key={group.id}
            aria-label={group.label}
            className='overflow-hidden rounded-xl border bg-card'
            style={{
              borderColor: `color-mix(in oklch, ${group.color} 33%, transparent)`,
              boxShadow: `0 6px 14px -7px color-mix(in oklch, ${group.color} 50%, transparent)`,
            }}
          >
            <div
              className='flex h-7 items-center gap-2 px-3 text-xs font-medium'
              style={{
                borderTop: '2px solid ' + group.color,
                backgroundColor: `color-mix(in oklch, ${group.color} 9%, transparent)`,
              }}
            >
              {group.label}
              <span className='text-muted-foreground tabular-nums'>
                {group.vms.length}
              </span>
            </div>
            <div
              role='list'
              className='grid gap-3 p-3'
              style={{
                gridTemplateColumns:
                  'repeat(auto-fill,minmax(min(100%,' + minWidth + '),1fr))',
              }}
            >
              {group.vms.map((vm) => (
                <div
                  role='listitem'
                  key={vm.id}
                  className='min-w-0 rounded-lg border-s-2 [&>article]:h-full'
                  style={{ borderInlineStartColor: group.color }}
                >
                  {size === 's' ? (
                    <VmUnit
                      vm={vm}
                      accounts={accounts}
                      now={now}
                      selection={renderSelection?.(vm)}
                    />
                  ) : (
                    <VmBlade
                      vm={vm}
                      accounts={accounts}
                      size={size}
                      now={now}
                      selection={renderSelection?.(vm)}
                    />
                  )}
                </div>
              ))}
            </div>
          </section>
        ))}
      {!stateGroups.length && (
        <p className='rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground'>
          没有符合当前筛选的账号。
        </p>
      )}
    </section>
  )
}
