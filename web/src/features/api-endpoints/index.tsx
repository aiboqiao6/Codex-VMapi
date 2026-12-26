import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { VIEW_TITLES } from '@/config/nav'
import type { ApiEndpoint } from '@/types/panel-api-endpoints'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'
import { Search, PlugZap, Plus } from 'lucide-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { PageHeader } from '@/components/page-header'
import { CardGridSkeleton } from '@/components/page-skeletons'
import { QueryGate } from '@/components/query-gate'
import { EndpointDetailSheet } from '@/features/api-endpoints/endpoint-detail-sheet'
import { apiEndpointsQueryOptions } from '@/features/api-endpoints/queries'

export function ApiEndpointsPage() {
  const qc = useQueryClient()
  const q = useQuery(apiEndpointsQueryOptions())
  const items = q.data?.items || []
  const [creating, setCreating] = useState(false)
  const [editId, setEditId] = useState('')
  const [del, setDel] = useState<ApiEndpoint | null>(null)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all' | 'enabled' | 'disabled'>('all')
  const [checks, setChecks] = useState<Record<string, string>>({})
  const visibleItems = items.filter(item => {
    const text = [item.name, item.base_url, item.prefix, ...(item.models || []).map(model => model.alias)].join(' ').toLowerCase()
    return text.includes(search.trim().toLowerCase()) && (filter === 'all' || (filter === 'disabled') === !!item.disabled)
  })
  const editing = items.find((item) => item.id === editId) || null
  const stats = summarize(items)
  const refresh = () => qc.invalidateQueries({ queryKey: apiEndpointsQueryOptions().queryKey })

  const toggle = useMutation({
    mutationFn: ({ id, disabled }: { id: string; disabled: boolean }) =>
      api(`/api/panel/api-endpoints/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ disabled }),
      }),
    onSuccess: async (_data, vars) => {
      toast.success(vars.disabled ? '已停用' : '已启用')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const check = useMutation({
    mutationFn: async (id: string) => {
      const start = performance.now()
      await api('/api/panel/api-endpoints/' + encodeURIComponent(id) + '/fetch-models', {method:'POST',body:JSON.stringify({apply:false})})
      return {id,ms:Math.round(performance.now()-start)}
    },
    onSuccess: ({id,ms}) => {setChecks(previous => ({...previous,[id]:'连接正常 · '+ms+' ms'}));toast.success('供应商连接正常')},
    onError: (error: Error, id) => {setChecks(previous => ({...previous,[id]:'检测失败'}));toast.error(error.message)},
  })

  return (
    <PageHeader
      title={VIEW_TITLES.api}
      extra={
        <Button
          onClick={() => {
            setEditId('')
            setCreating(true)
          }}
        >
          <Plus className="size-4" aria-hidden="true" />添加供应商
        </Button>
      }
    >
      <div className="mb-5 space-y-4">
        <p className="text-sm text-muted-foreground">管理上游 API Key、接口和模型。在密钥页选择「API 供应商」后调用。</p>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full sm:max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" aria-hidden="true" />
            <Input aria-label="搜索供应商" placeholder="搜索名称、域名或模型…" value={search} onChange={event => setSearch(event.target.value)} className="pl-9" />
          </div>
          <div className="flex gap-1" aria-label="供应商状态">
            {(['all','enabled','disabled'] as const).map(value => <Button key={value} size="sm" variant={filter === value ? 'secondary' : 'ghost'} aria-pressed={filter === value} onClick={() => setFilter(value)}>{{all:'全部',enabled:'已启用',disabled:'已停用'}[value]}</Button>)}
          </div>
        </div>
      </div>
      <QueryGate
        loading={q.isLoading}
        error={q.error}
        skeleton={
          <div className="space-y-4">
            <div className="flex flex-wrap gap-4">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-4 w-24" />
            </div>
            <CardGridSkeleton cards={6} className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" />
          </div>
        }
      >
        {items.length === 0 ? (
          <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
            还没有供应商。点击「添加供应商」，选择官方预设或填写自定义地址与 API Key。
          </p>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
              <span>供应商 {stats.count}</span>
              <span>
                {stats.ready}/{stats.total} key 可用
              </span>
              <span>停用 {stats.disabled}</span>
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {visibleItems.map((endpoint) => (
                <EndpointCard
                  key={endpoint.id}
                  endpoint={endpoint}
                  busy={toggle.isPending}
                  checking={check.isPending && check.variables === endpoint.id}
                  checkResult={checks[endpoint.id]}
                  onCheck={() => check.mutate(endpoint.id)}
                  onEdit={() => {
                    setCreating(false)
                    setEditId(endpoint.id)
                  }}
                  onToggle={() =>
                    toggle.mutate({
                      id: endpoint.id,
                      disabled: !endpoint.disabled,
                    })
                  }
                  onDelete={() => setDel(endpoint)}
                />
              ))}
            </div>
            {!visibleItems.length ? <p className="py-10 text-center text-sm text-muted-foreground">没有匹配的供应商</p> : null}
          </div>
        )}
      </QueryGate>
      <EndpointDetailSheet
        open={creating || !!editing}
        endpoint={creating ? null : editing}
        presets={q.data?.presets || []}
        onOpenChange={(open) => {
          if (open) return
          setCreating(false)
          setEditId('')
        }}
      />
      <ConfirmDialog
        open={!!del}
        onOpenChange={() => setDel(null)}
        title="删除供应商"
        desc={`会删掉「${del?.name || del?.id || ''}」下的全部上游 key 和模型。`}
        confirmText="删除"
        cancelBtnText="取消"
        destructive
        handleConfirm={() => {
          if (!del) return
          api(`/api/panel/api-endpoints/${encodeURIComponent(del.id)}`, {
            method: 'DELETE',
          })
            .then(() => {
              toast.success('已删除')
              setDel(null)
              return refresh()
            })
            .catch((e: Error) => toast.error(e.message))
        }}
      />
    </PageHeader>
  )
}

function EndpointCard({
  endpoint,
  busy,
  onEdit,
  onToggle,
  onDelete,
  onCheck,
  checking,
  checkResult,
}: {
  endpoint: ApiEndpoint
  busy: boolean
  onEdit: () => void
  onToggle: () => void
  onDelete: () => void
  onCheck: () => void
  checking: boolean
  checkResult?: string
}) {
  const keys = endpoint.api_key_entries || []
  const ready = keys.filter((entry) => !entry.disabled).length
  const models = endpoint.models || []
  return (
    <Card
      className={cn(
        'h-full min-w-0 cursor-pointer transition-colors',
        endpoint.disabled ? 'bg-muted/60' : 'hover:bg-accent/40',
      )}
      onClick={onEdit}
    >
      <CardContent className="space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 truncate font-medium">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted text-sm"><PlugZap className="size-4" aria-hidden="true" /></span>
              <span className="truncate">{endpoint.name || 'api'}</span>
              <Badge variant="outline" className="shrink-0 font-normal">
                {kindLabel(endpoint.kind)}
              </Badge>
            </div>
            <p className="truncate font-mono text-xs text-muted-foreground">
              {endpoint.base_url || '未填地址'}
              {endpoint.prefix ? ` · prefix ${endpoint.prefix}` : ''}
            </p>
          </div>
          <span className={cn('shrink-0 text-xs', endpoint.disabled ? 'text-muted-foreground' : 'text-emerald-600 dark:text-emerald-400')}>{endpoint.disabled ? '已停用' : '已启用'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            {ready}/{keys.length} key 可用
          </span>
          <span>{models.length} 模型</span>
          <span>{endpoint.wire_api === 'responses' ? 'Responses' : endpoint.wire_api === 'chat' ? 'Chat Completions' : 'OpenAI 兼容'}</span>
          {endpoint.priority ? <span>优先 {endpoint.priority}</span> : null}
          {endpoint.protocol !== 'openai' ? (
            <span>{endpoint.auth_scheme === 'authorization_bearer' ? 'Bearer' : 'x-api-key'}</span>
          ) : null}
        </div>
        {models.length ? (
          <div className="flex flex-wrap gap-1">
            {models.map((model) => (
              <Badge key={`${model.name}:${model.alias}`} variant="secondary">
                {model.alias}
              </Badge>
            ))}
          </div>
        ) : null}
        <div className="flex flex-wrap gap-1 border-t pt-2">
          <Button size="sm" variant="outline" loading={checking} disabled={checking || !ready} onClick={event => {event.stopPropagation();onCheck()}}>检测连接</Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={(event) => {
              event.stopPropagation()
              onEdit()
            }}
          >
            编辑
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation()
              onToggle()
            }}
          >
            {endpoint.disabled ? '启用' : '停用'}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            onClick={(event) => {
              event.stopPropagation()
              onDelete()
            }}
          >
            删除
          </Button>
        </div>
        {checkResult ? <p role="status" className="text-xs text-muted-foreground">{checkResult}</p> : null}
      </CardContent>
    </Card>
  )
}

function summarize(items: ApiEndpoint[]) {
  let ready = 0
  let total = 0
  let disabled = 0
  for (const item of items) {
    if (item.disabled) disabled += 1
    const keys = item.api_key_entries || []
    total += keys.length
    ready += item.disabled ? 0 : keys.filter((entry) => !entry.disabled).length
  }
  return { count: items.length, ready, total, disabled }
}

function kindLabel(kind: ApiEndpoint['kind']): string {
  if (kind === 'openai') return 'OpenAI 官方'
  return '自定义'
}
