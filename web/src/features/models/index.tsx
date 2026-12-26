import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useBlocker } from '@tanstack/react-router'
import { VIEW_TITLES } from '@/config/nav'
import { AlertTriangle } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { EmptyState } from '@/components/empty-state'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { modelPolicyQueryOptions } from '@/features/models/queries'
import { EntryStrip } from './entry-strip'
import { ImageToolSection } from './image-tool-section'
import { mappingTargets } from './model-mapping'
import { ModelMappingCard } from './model-mapping-card'
import { ModelRow } from './model-row'
import { resetConfirmText, syncConfirmText } from './page-messages'
import {
  type BetaFilter,
  type ModelEntry,
  type ModelParams,
  type ModelPolicy,
  type Pass1mMode,
  type PolicyPayload,
  applyPassContext1m,
  cloneJson,
  familyOptions,
  filterModels,
  hydratePolicy,
  listModelEntries,
  policyStats,
} from './policy'

export function ModelsPage() {
  const qc = useQueryClient()
  const [pageTab, setPageTab] = useState<'models' | 'pricing'>('models')
  const catalogPlatform = 'openai' as const
  const q = useQuery(modelPolicyQueryOptions(catalogPlatform))

  const [draft, setDraft] = useState<ModelPolicy>(() => hydratePolicy(null))
  const [savedSnap, setSavedSnap] = useState('')
  const [qtext, setQtext] = useState('')
  const [family, setFamily] = useState('all')
  const [beta] = useState<BetaFilter>('all')
  const [expanded, setExpanded] = useState<string | null>(null)

  useEffect(() => {
    if (!q.data) return
    const pol = hydratePolicy(q.data.policy)
    setDraft(pol)
    setSavedSnap(JSON.stringify(pol))
  }, [q.data])

  const all = useMemo(() => listModelEntries(draft), [draft])
  const effectiveIds = useMemo(() => {
    const ids = new Set<string>()
    for (const row of q.data?.effective || []) {
      if (row.id) ids.add(row.id)
    }
    return ids
  }, [q.data?.effective])
  const visible = useMemo(() => filterModels(all, draft, qtext, family, beta), [all, draft, qtext, family, beta])
  const families = useMemo(() => familyOptions(all), [all])
  const stats = policyStats(all, draft, effectiveIds)
  const dirty = JSON.stringify(draft) !== savedSnap

  useEffect(() => {
    const onLeave = (e: BeforeUnloadEvent) => {
      if (!dirty) return
      e.preventDefault()
    }
    window.addEventListener('beforeunload', onLeave)
    return () => window.removeEventListener('beforeunload', onLeave)
  }, [dirty])

  // beforeunload only covers tab close/reload — client-side route changes
  // (sidebar nav, browser back) go through the router and never fire it.
  useBlocker({
    shouldBlockFn: () => {
      if (!dirty) return false
      return !window.confirm('有未保存更改。离开模型页会丢弃这些改动，确认离开？')
    },
    enableBeforeUnload: false,
  })

  const save = useMutation({
    mutationFn: () =>
      api('/api/panel/model-policy', {
        method: 'PUT',
        body: JSON.stringify({ policy: draft, platform: catalogPlatform }),
      }),
    onSuccess: async () => {
      toast.success('模型策略已保存')
      await qc.invalidateQueries({
        queryKey: modelPolicyQueryOptions(catalogPlatform).queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const reset = useMutation({
    mutationFn: () =>
      api('/api/panel/model-policy/reset', {
        method: 'POST',
        body: JSON.stringify({ platform: catalogPlatform }),
      }),
    onSuccess: async () => {
      toast.success('已恢复默认')
      await qc.invalidateQueries({
        queryKey: modelPolicyQueryOptions(catalogPlatform).queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const syncGpt = useMutation({
    mutationFn: () =>
      api<PolicyPayload>('/api/panel/model-policy/sync-codex', {
        method: 'POST',
        body: '{}',
      }),
    onSuccess: async (data) => {
      toast.success(`已同步 GPT 目录 (${data.synced || 0})`)
      await qc.invalidateQueries({
        queryKey: modelPolicyQueryOptions('openai').queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  function patchModel(id: string, fn: (rec: Omit<ModelEntry, 'id'>) => void) {
    setDraft((prev) => {
      const next = cloneJson(prev)
      const rec = next.models?.[id]
      if (!rec) return prev
      fn(rec)
      return next
    })
  }

  function setParam(id: string, key: keyof ModelParams, value: string | number) {
    patchModel(id, (rec) => {
      rec.params = rec.params || {}
      if (key === 'on_enabled') {
        rec.params.on_enabled = value === 'convert_to_adaptive' ? 'passthrough' : String(value)
        return
      }
      if (key === 'on_adaptive') {
        rec.params.on_adaptive = String(value)
        return
      }
      rec.params[key] = Number(value) || 0
    })
  }

  function batch(action: 'enable' | 'disable' | 'invert') {
    setDraft((prev) => {
      const next = cloneJson(prev)
      for (const rec of Object.values(next.models || {})) {
        if (action === 'enable') rec.enabled = true
        else if (action === 'disable') rec.enabled = false
        else rec.enabled = rec.enabled === false
      }
      return next
    })
  }

  function requestExpand(id: string) {
    if (expanded && expanded !== id && dirty) {
      const ok = window.confirm('有未保存更改。切换模型不会丢草稿，离开页面前请先保存。仍要切换？')
      if (!ok) return
    }
    setExpanded((cur) => (cur === id ? null : id))
  }

  function setImageTool(id: string, on: boolean) {
    setDraft((prev) => {
      const next = cloneJson(prev)
      next.image_tools = { ...(next.image_tools || {}), [id]: { enabled: on } }
      return next
    })
  }

  function setPass1m(id: string, mode: Pass1mMode) {
    patchModel(id, (rec) => applyPassContext1m(rec, mode))
  }
  const imageTools = q.data?.image_tools || []
  // Mapping targets follow the saved policy: the server validates against it.
  const gptTargets = mappingTargets(q.data?.models || [])
  const imageIds = imageTools.flatMap((m) => [m.id, ...m.snapshots])
  const poolHint = 'GPT 账号通过各自容器中的二开 Codex 客户端执行。'

  return (
    <PageHeader
      title={VIEW_TITLES.models}
      description="GPT 模型目录、模型参数、别名和图片工具。"
      fluid
      extra={
        pageTab === 'models' ? (
          <div className="flex flex-wrap gap-2">
            {
              <Button
                variant="outline"
                className="cursor-pointer"
                onClick={() => {
                  const ask = syncConfirmText(dirty, ' GPT ')
                  if (ask && !window.confirm(ask)) return
                  syncGpt.mutate()
                }}
                disabled={syncGpt.isPending}
              >
                {syncGpt.isPending ? '同步中…' : '同步 GPT'}
              </Button>
            }
            <Button
              variant="outline"
              className="cursor-pointer"
              onClick={() => {
                if (!window.confirm(resetConfirmText(dirty))) return
                reset.mutate()
              }}
              disabled={reset.isPending}
            >
              恢复默认
            </Button>
            <Button
              variant={dirty ? 'default' : 'outline'}
              className="cursor-pointer"
              onClick={() => save.mutate()}
              disabled={save.isPending || !dirty}
            >
              {dirty ? '保存更改' : '已保存'}
            </Button>
          </div>
        ) : undefined
      }
    >
      <Tabs
        value={pageTab}
        onValueChange={(value) => {
          if (value === 'models' || value === 'pricing') setPageTab(value)
        }}
        className="gap-4"
      >
        <TabsList aria-label="模型页分区">
          <TabsTrigger value="models" className="cursor-pointer px-4">
            模型
          </TabsTrigger>
        </TabsList>
        <TabsContent value="models">
          <EntryStrip />
          <QueryGate
            loading={q.isLoading}
            error={q.error}
            skeleton={
              <div className="space-y-3">
                <div className="h-32 rounded-2xl bg-muted" />
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="h-44 rounded-xl bg-muted" />
                  ))}
                </div>
              </div>
            }
          >
            <div className="space-y-4">
              <section className="rounded-2xl border border-border/70 bg-card p-4 shadow-sm">
                <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
                  <div className="min-w-0 space-y-3">
                    <div className="max-w-3xl space-y-1">
                      <h3 className="text-xl font-semibold tracking-tight">{'GPT / Codex 官方模型矩阵'}</h3>
                      <p className="text-sm leading-6 text-muted-foreground">{poolHint}</p>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:w-[28rem]">
                    <PoolStat label="配置" value={stats.configured} />
                    <PoolStat label="启用" value={stats.enabled} />
                    <PoolStat label="对外" value={stats.live} />
                    <PoolStat label={'未对外'} value={all.filter((m) => !effectiveIds.has(m.id)).length} />
                  </div>
                </div>
              </section>

              {<ModelMappingCard targets={gptTargets} imageIds={imageIds} />}

              {dirty ? (
                <p
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-[color:var(--status-caution)]/40 bg-[color:var(--status-caution)]/10 px-3 py-2 text-sm text-foreground"
                >
                  <AlertTriangle className="size-4 shrink-0 text-[color:var(--status-caution)]" />
                  有未保存更改。离开页面或切换平台前请先保存。
                </p>
              ) : null}

              {null}

              <section className="rounded-2xl border border-border/70 bg-card p-3 shadow-sm">
                <div className="grid gap-2 lg:grid-cols-[18rem_minmax(0,1fr)_auto] lg:items-center">
                  <Input
                    className="w-full"
                    type="search"
                    placeholder="搜索模型 / 别名…"
                    aria-label="搜索模型"
                    value={qtext}
                    onChange={(e) => setQtext(e.target.value)}
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {families.map((f) => (
                      <Button
                        key={f}
                        size="sm"
                        className="cursor-pointer"
                        variant={family === f ? 'default' : 'outline'}
                        onClick={() => setFamily(f)}
                      >
                        {f === 'all' ? '全部' : f}
                      </Button>
                    ))}
                    {null}
                  </div>
                  <div className="flex flex-wrap gap-1.5 lg:justify-end">
                    <Button size="sm" variant="ghost" onClick={() => batch('enable')}>
                      全开
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => batch('disable')}>
                      全关
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => batch('invert')}>
                      反选
                    </Button>
                  </div>
                </div>
              </section>

              {visible.length === 0 ? (
                <EmptyState
                  reason={
                    qtext || family !== 'all' || beta !== 'all'
                      ? '无匹配模型。改搜索或筛选条件。'
                      : '暂无 GPT 模型。可先同步 GPT 目录。'
                  }
                />
              ) : (
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {visible.map((m) => (
                    <ModelRow
                      key={m.id}
                      model={m}
                      live={effectiveIds.has(m.id)}
                      pol={draft}
                      open={expanded === m.id}
                      platform={catalogPlatform}
                      onToggleOpen={() => requestExpand(m.id)}
                      onToggleEnabled={(on) =>
                        patchModel(m.id, (rec) => {
                          rec.enabled = on
                        })
                      }
                      onModel={(fn) => patchModel(m.id, fn)}
                      onParam={(key, value) => setParam(m.id, key, value)}
                      onPass1m={(mode) => setPass1m(m.id, mode)}
                    />
                  ))}
                </div>
              )}

              {<ImageToolSection models={imageTools} enabled={draft.image_tools} onToggle={setImageTool} />}
            </div>
          </QueryGate>
        </TabsContent>
      </Tabs>
    </PageHeader>
  )
}

function PoolStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-border/70 bg-background/60 px-3 py-2">
      <div className="text-[11px] font-medium tracking-wide text-muted-foreground">{label}</div>
      <div className="field-count mt-1 text-lg font-semibold">{value}</div>
    </div>
  )
}
