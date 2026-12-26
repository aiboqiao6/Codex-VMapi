import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { TestModelsPayload, Vm } from '@/types/panel-vm'
import { Minimize2, Play, Square } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { accountEntries } from './account-inventory-model'
import { PELICAN_PROMPT } from './gateway-account-chat'
import { ModelOutput } from './model-output'
import { TestChatResultCard } from './test-chat-result-card'
import type { TestChatResult } from './test-chat-types'
import { testResultText, testResultCharacters } from './test-result-text'
import { useVmPerms } from './vm-perms'

type Item = {
  vm?: Vm
  state: 'queued' | 'running' | 'done' | 'cancelled'
  result?: TestChatResult | null
  review_error?: string
}
type Job = {
  id: string
  status:
    | 'running'
    | 'cancelling'
    | 'completed'
    | 'cancelled'
    | 'interrupted'
    | 'failed'
  items: Item[]
  error?: string
}
const itemId = (item: Item) => item.vm?.id || ''
const itemName = (item: Item) => item.vm?.email || item.vm?.name || itemId(item)
type Selection = { vms: Vm[]; selectedIds: string[] }

const batchKey = ['panel', 'account-test-batch']
const active = (job: Job | null | undefined) =>
  !!job && ['running', 'cancelling'].includes(job.status)

/** Launcher only. The task and dialog live above route changes. */
export function BatchAccountTest({
  vms,
  selectedIds = [],
  label = '一键测试',
}: {
  vms: Vm[]
  selectedIds?: string[]
  label?: string
}) {
  return (
    <Button
      size='sm'
      variant='outline'
      disabled={!accountEntries(vms, []).some((row) => row.testable)}
      onClick={() =>
        window.dispatchEvent(
          new CustomEvent('open-account-test-batch', {
            detail: { vms, selectedIds },
          })
        )
      }
    >
      <Play className='size-3.5' />
      {label}
    </Button>
  )
}

/** Global controller task monitor: closing/minimizing never sends cancellation. */
export function BatchAccountTestMonitor() {
  const perms = useVmPerms()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [choosingTargets, setChoosingTargets] = useState(false)
  const [targets, setTargets] = useState<Selection>({
    vms: [],
    selectedIds: [],
  })
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const candidates = accountEntries(targets.vms, []).filter(
    (row) => row.testable
  )
  const chosen = candidates.filter((row) => checked.has(row.id))
  const [prompt, setPrompt] = useState(PELICAN_PROMPT)
  const [model, setModel] = useState('')
  const [concurrency, setConcurrency] = useState('1')
  const workers = Number(concurrency)
  const validConcurrency =
    Number.isInteger(workers) && workers >= 1 && workers <= 100
  const [failurePolicy, setFailurePolicy] = useState('cooldown')
  const [effort, setEffort] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const promptEdited = useRef(false)
  const lastFinished = useRef('')
  const batch = useQuery({
    queryKey: batchKey,
    queryFn: () => api<{ job: Job | null }>('/api/panel/account-test-batch'),
    enabled: perms.admin,
    refetchInterval: 1500,
    refetchIntervalInBackground: true,
    retry: false,
  })
  const summary = batch.data?.job
  const details = useQuery({
    queryKey: [...batchKey, 'results', summary?.id],
    queryFn: () =>
      api<{ job: Job | null }>('/api/panel/account-test-batch?results=1'),
    enabled: perms.admin && open && !!summary,
    refetchInterval: open && active(summary) ? 2000 : false,
    staleTime: 0,
  })
  // Prefer fresh status from the small polling payload; full text is fetched only in the dialog.
  const resultsById = new Map(
    details.data?.job?.id === summary?.id
      ? details.data?.job?.items.map((item) => [itemId(item), item.result])
      : []
  )
  const job = summary
    ? {
        ...summary,
        items: summary.items.map((item) => ({
          ...item,
          result: resultsById.get(itemId(item)) ?? null,
        })),
      }
    : null
  const running = active(summary)
  const items = job?.items || []
  const done = items.filter((item) =>
    ['done', 'cancelled'].includes(item.state)
  ).length
  const percent = items.length ? Math.round((done / items.length) * 100) : 0
  const models = useQuery({
    queryKey: ['panel', 'batch-test-models'],
    queryFn: () =>
      api<TestModelsPayload>('/api/panel/test-models?platform=openai'),
    enabled: perms.admin && open,
    staleTime: 60000,
  })
  const available = models.data?.items || models.data?.models || []
  const chosenModel =
    [model, models.data?.account_testing?.model].find((id) =>
      available.some((item) => item.id === id)
    ) ||
    available[0]?.id ||
    ''
  useEffect(() => {
    if (!promptEdited.current && models.data?.account_testing?.prompt)
      setPrompt(models.data.account_testing.prompt)
  }, [models.data?.account_testing?.prompt])
  useEffect(() => {
    const show = (event: Event) => {
      const incoming = (event as CustomEvent<Selection>).detail
      if (!incoming) return
      setTargets(incoming)
      setChoosingTargets(false)
      const eligible = accountEntries(incoming.vms, []).filter(
        (row) => row.testable
      )
      setChecked(
        new Set(
          incoming.selectedIds.length
            ? incoming.selectedIds
            : eligible.map((row) => row.id)
        )
      )
      setOpen(true)
    }
    window.addEventListener('open-account-test-batch', show)
    return () => window.removeEventListener('open-account-test-batch', show)
  }, [])
  useEffect(() => {
    if (!summary || active(summary) || lastFinished.current === summary.id)
      return
    lastFinished.current = summary.id
    void qc.invalidateQueries({ queryKey: ['panel', 'account-reviews'] })
    void qc.invalidateQueries({ queryKey: ['panel', 'vms'] })
    void qc.invalidateQueries({
      queryKey: [...batchKey, 'results', summary.id],
    })
  }, [summary, qc])
  const start = async () => {
    if (
      !chosen.length ||
      !prompt.trim() ||
      !chosenModel.trim() ||
      !validConcurrency
    )
      return
    setSubmitting(true)
    try {
      const response = await api<{ job: Job }>(
        '/api/panel/account-test-batch',
        {
          method: 'POST',
          body: JSON.stringify({
            vm_ids: chosen.map((row) => row.id),
            model: chosenModel,
            mode: workers > 1 ? 'parallel' : 'round_robin',
            concurrency: workers,
            failure_policy: failurePolicy,
            prompt,
            reasoning_effort:
              effort ||
              models.data?.account_testing?.reasoning_effort ||
              'high',
          }),
        }
      )
      qc.setQueryData(batchKey, response)
      toast.success('后台测试已开始，关闭浏览器仍会继续')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '启动失败')
    } finally {
      setSubmitting(false)
    }
  }
  const cancel = async () => {
    setSubmitting(true)
    try {
      await api('/api/panel/account-test-batch/cancel', { method: 'POST' })
      await batch.refetch()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '停止失败')
    } finally {
      setSubmitting(false)
    }
  }
  const progress = (
    <div className='space-y-1'>
      <div className='flex justify-between gap-3 text-xs'>
        <span>
          {summary?.status === 'cancelling' ? '正在停止' : '测试中'} · {done}/
          {items.length}
        </span>
        <span>{percent}%</span>
      </div>
      <div
        role='progressbar'
        aria-label='账号测试进度'
        aria-valuemin={0}
        aria-valuemax={items.length}
        aria-valuenow={done}
        className='h-2 overflow-hidden rounded bg-muted'
      >
        <div
          className='h-full bg-primary transition-all'
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  )
  if (!perms.admin) return null
  return (
    <>
      {running && !open ? (
        <aside className='mx-4 my-2 flex flex-wrap items-center gap-3 rounded-lg border bg-card px-4 py-3'>
          <div className='min-w-48 flex-1' aria-live='polite'>
            {progress}
          </div>
          <Button size='sm' onClick={() => setOpen(true)}>
            回到测试窗口
          </Button>
        </aside>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='block h-dvh w-screen max-w-none space-y-3 overflow-y-auto rounded-none border-0 p-4 sm:max-w-none'>
          <DialogHeader className='text-start'>
            <DialogTitle>鹈鹕测试</DialogTitle>
            <DialogDescription>
              手动鹈鹕测试跳过本地冷却和额度限制，仍受维护状态、并发和上游实际额度限制。关闭窗口后继续执行。
            </DialogDescription>
          </DialogHeader>
          <div className='flex flex-wrap gap-2'>
            <Button size='sm' variant='outline' onClick={() => setOpen(false)}>
              <Minimize2 />
              最小化
            </Button>
            {running ? (
              <Button
                size='sm'
                variant='outline'
                disabled={submitting || summary?.status === 'cancelling'}
                onClick={() => void cancel()}
              >
                <Square />
                停止测试
              </Button>
            ) : null}
          </div>
          {running ? (
            progress
          ) : summary ? (
            <p className='text-xs text-muted-foreground'>
              {summary.status === 'completed' ? '测试完成' : '测试已结束'} ·{' '}
              {done}/{items.length}
            </p>
          ) : null}
          {batch.isError ? (
            <p role='alert' className='text-sm text-destructive'>
              无法读取后台进度，请稍后重试；关闭页面不会停止任务。
            </p>
          ) : null}
          {candidates.length ? (
            <div className='flex flex-wrap items-center gap-3'>
              <Button
                size='sm'
                variant='outline'
                aria-expanded={choosingTargets}
                aria-controls='batch-test-targets'
                disabled={running || submitting}
                onClick={() => setChoosingTargets((value) => !value)}
              >
                选择测试的账号
              </Button>
              <span className='text-xs text-muted-foreground'>
                已选择 {chosen.length} 个账号 / 上游
              </span>
            </div>
          ) : null}
          {candidates.length && choosingTargets ? (
            <fieldset
              id='batch-test-targets'
              disabled={running || submitting}
              className='space-y-2 rounded-lg border p-3'
            >
              <legend className='px-1 text-sm font-medium'>
                测试目标 · 已选 {chosen.length}
              </legend>
              <div className='flex gap-2'>
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() =>
                    setChecked(new Set(candidates.map((row) => row.id)))
                  }
                >
                  全选
                </Button>
                <Button
                  size='sm'
                  variant='ghost'
                  onClick={() => setChecked(new Set())}
                >
                  全不选
                </Button>
              </div>
              <div className='grid max-h-40 grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] gap-1.5 overflow-y-auto'>
                {candidates.map((row) => (
                  <div
                    key={row.id}
                    className='min-w-0 rounded-md border bg-card has-[[data-state=checked]]:border-primary/60'
                  >
                    <label className='flex min-w-0 cursor-pointer items-center gap-2 px-2 py-1.5 text-xs'>
                      <Checkbox
                        checked={checked.has(row.id)}
                        onCheckedChange={(value) =>
                          setChecked((old) => {
                            const next = new Set(old)
                            if (value === true) next.add(row.id)
                            else next.delete(row.id)
                            return next
                          })
                        }
                      />
                      <span className='truncate' title={row.name}>
                        {row.name}
                      </span>
                    </label>
                  </div>
                ))}
              </div>
            </fieldset>
          ) : null}
          <div className='grid gap-3 sm:grid-cols-2'>
            <div className='space-y-1.5'>
              <Label htmlFor='batch-gpt-model'>GPT 测试模型</Label>
              <select
                className='h-9 w-full rounded-md border bg-background px-2 text-sm'
                id='batch-gpt-model'
                value={chosenModel}
                disabled={running || submitting || !available.length}
                onChange={(event) => setModel(event.target.value)}
              >
                {!available.length && (
                  <option value=''>等待客户端模型目录</option>
                )}
                {available.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label || item.id}
                  </option>
                ))}
              </select>
            </div>
            <div className='flex flex-wrap gap-3'>
              <label className='grid gap-1 text-sm'>
                思考强度
                <select
                  className='rounded-md border bg-background px-2 py-1'
                  disabled={running || submitting}
                  value={
                    effort ||
                    models.data?.account_testing?.reasoning_effort ||
                    'high'
                  }
                  onChange={(event) => setEffort(event.target.value)}
                >
                  {[
                    'none',
                    'minimal',
                    'low',
                    'medium',
                    'high',
                    'xhigh',
                    'max',
                    'ultra',
                    'persistent',
                  ].map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
              <label className='grid gap-1 text-sm'>
                并发数
                <Input
                  className='h-8 w-20'
                  type='number'
                  min={1}
                  max={100}
                  step={1}
                  value={concurrency}
                  onChange={(event) => setConcurrency(event.target.value)}
                  aria-invalid={!validConcurrency}
                  disabled={running || submitting}
                />
              </label>
              <label className='grid gap-1 text-sm'>
                测试失败
                <select
                  className='rounded-md border bg-background px-2 py-1'
                  disabled={running || submitting}
                  value={failurePolicy}
                  onChange={(event) => setFailurePolicy(event.target.value)}
                >
                  <option value='cooldown'>进入冷却</option>
                  <option value='keep'>保持正常使用</option>
                </select>
              </label>
            </div>
            <div className='space-y-1.5 sm:col-span-2'>
              <Label htmlFor='batch-test-prompt'>Prompt</Label>
              <Textarea
                id='batch-test-prompt'
                value={prompt}
                disabled={running || submitting}
                onChange={(e) => {
                  promptEdited.current = true
                  setPrompt(e.target.value)
                }}
              />
            </div>
          </div>
          <Button
            disabled={
              running ||
              submitting ||
              !chosen.length ||
              !chosenModel ||
              !validConcurrency ||
              !prompt.trim()
            }
            onClick={() => void start()}
          >
            <Play />
            开始测试（{chosen.length}）
          </Button>
          {!candidates.length ? (
            <p className='text-xs text-muted-foreground'>
              重新测试请从账号列表点击“一键测试”。
            </p>
          ) : null}
          {summary?.status === 'interrupted' ? (
            <p role='alert'>
              控制服务曾重启，未完成的测试已中断，已有结果保留。
            </p>
          ) : null}
          {summary?.error ? <p role='alert'>{summary.error}</p> : null}
          {details.isError ? (
            <p role='alert'>
              测试结果读取失败。
              <Button
                size='sm'
                variant='ghost'
                onClick={() => void details.refetch()}
              >
                重试
              </Button>
            </p>
          ) : null}
          {items.length ? (
            <section
              aria-label='账号测试结果'
              className='grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] items-start gap-3 border-t pt-3'
            >
              {items.map((item) => (
                <BatchResultTile
                  key={`${job?.id}-${itemId(item)}`}
                  item={item}
                  allowReview={!running}
                />
              ))}
            </section>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}

export function BatchResultTile({
  item,
  allowReview,
}: {
  item: Item
  allowReview: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const result = item.result
  const answer = result ? testResultText(result) : ''
  const status =
    item.state === 'queued'
      ? '等待'
      : item.state === 'running'
        ? '测试中…'
        : item.state === 'cancelled'
          ? '已停止'
          : result
            ? result.ok
              ? '成功'
              : '失败'
            : '正在读取结果…'
  return (
    <article
      className={cn(
        'min-w-0 space-y-2 rounded-lg border border-s-2 bg-card p-2.5',
        item.state === 'running' && 'border-s-sky-500',
        result?.ok === true && 'border-s-emerald-500',
        result?.ok === false && 'border-s-destructive'
      )}
    >
      <header className='flex items-start justify-between gap-2'>
        <div className='min-w-0'>
          <h3 className='truncate text-sm font-medium' title={itemName(item)}>
            {itemName(item)}
          </h3>
          <p className='truncate text-xs text-muted-foreground'>
            {itemId(item)}
            {result?.model ? ` · ${result.model}` : ''}
          </p>
        </div>
        <span className='shrink-0 text-xs tabular-nums'>{status}</span>
      </header>
      {answer ? (
        <ModelOutput text={answer} compact />
      ) : (
        <p className='flex min-h-24 items-center justify-center rounded-md bg-muted/30 px-2 text-center text-xs text-muted-foreground'>
          {result?.error?.message || (result ? '没有返回绘图内容' : status)}
        </p>
      )}
      {result && item.vm ? (
        <>
          <div className='flex items-center justify-between gap-2'>
            <span className='text-xs text-muted-foreground tabular-nums'>
              {result.duration_ms ?? 0} ms ·{' '}
              {testResultCharacters(result).toLocaleString()} 字符
            </span>
            <Button
              size='sm'
              variant='ghost'
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? '收起详情' : '详情与评审'}
            </Button>
          </div>
          {expanded ? (
            <TestChatResultCard
              vm={item.vm}
              result={result}
              running={false}
              allowReview={allowReview}
              showOutput={false}
            />
          ) : null}
        </>
      ) : null}
      {item.review_error ? (
        <p role='alert' className='text-xs text-destructive'>
          {item.review_error}
        </p>
      ) : null}
    </article>
  )
}
