import type { OpsWindow } from '@/types/panel-overview'
import { fmtMs, fmtNum, fmtRate } from '@/lib/format'
import { cacheHitPct, fmtHitPct } from '@/lib/vm-usage'
import { PanelCard, StatCell } from '@/features/overview/panel-card'
import { trafficModelRows } from './traffic-models'

const causeLabels: Record<string, string> = {
  rush: '速刷优先',
  quota_exhausted: '额度触限',
  maintenance: '维护',
  resting: '休息',
  cooldown: '冷却',
  unavailable: '账号不可用',
  disabled: '暂停调度',
  kernel_unavailable: '桥接未就绪',
  upstream_failure: '上游失败',
  quota_refresh_failed: '额度刷新失败',
  busy: '原账号忙',
  stale_quota: '额度过期',
  instructions: '指令变化',
  tools: '工具变化',
  history: '历史变化',
  search: '搜索设置',
  tool_context: '工具尾随上下文',
  tool_batch: '工具批次',
  switch: '切号',
  missing: '原线程缺失',
  failed: '线程失败',
}

function causes(counts: Record<string, number>) {
  return Object.entries(counts)
    .sort(([, a], [, b]) => b - a)
    .map(([key, n]) => (causeLabels[key] || '其他') + ' ' + fmtNum(n))
    .join(' · ')
}

type OpsTone = 'ok' | 'warn' | 'bad' | 'neutral'

function slaTone(sla: number | undefined): OpsTone {
  if (sla == null) return 'neutral'
  const p = sla * 100
  if (p < 90) return 'bad'
  if (p < 99) return 'warn'
  return 'ok'
}

function errTone(rate: number | undefined): OpsTone {
  if (rate == null) return 'neutral'
  const p = rate * 100
  if (p >= 10) return 'bad'
  if (p >= 5) return 'warn'
  return 'ok'
}

function ttftTone(p95: number | null | undefined): OpsTone {
  if (p95 == null) return 'neutral'
  if (p95 >= 8000) return 'bad'
  if (p95 >= 4000) return 'warn'
  return 'neutral'
}

const TONE_TEXT: Record<OpsTone, string> = {
  ok: 'text-[color:var(--status-ok)]',
  warn: 'text-[color:var(--status-warn)]',
  bad: 'text-[color:var(--status-bad)]',
  neutral: '',
}

/** 流量 · 首字延迟 + 模型分布。对齐 index.html 的 `renderTrafficOps(ops, {showModels})`. */
export function TrafficOps({
  ops,
  showModels = false,
}: {
  ops: OpsWindow | undefined
  showModels?: boolean
}) {
  const o = ops && !ops.error ? ops : {}
  const sla = o.sla != null ? o.sla * 100 : null
  const err = o.error_rate != null ? o.error_rate * 100 : null
  const ttft = o.ttft || {}
  const dur = o.duration || {}
  const models = showModels ? trafficModelRows(o.by_model || []) : []
  const streamPct = o.requests
    ? (((o.stream_requests || 0) / o.requests) * 100).toFixed(0)
    : null
  const hitPct =
    o.cache_hit_rate != null
      ? o.cache_hit_rate * 100
      : cacheHitPct(
          o.input_tokens,
          o.cache_read_tokens,
          o.cache_creation_tokens
        )
  const cache = o.cache_routing
  const returning = cache ? cache.reused + cache.moves + cache.borrowed : 0
  const sticky = o.sticky || {}
  const stickyPct = sticky.rate != null ? sticky.rate * 100 : null

  if (ops?.error) {
    return (
      <p className='rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground'>
        统计加载失败：{ops.error}
      </p>
    )
  }

  const cells: {
    label: string
    value: string
    hint?: string
    tone?: OpsTone
  }[] = [
    {
      label: '成功率',
      value: sla == null ? '—' : `${sla.toFixed(1)}%`,
      hint: `${fmtNum(o.success || 0)} / ${fmtNum(o.requests || 0)} · 错 ${fmtNum(o.errors || 0)}`,
      tone: slaTone(o.sla),
    },
    {
      label: '错误率',
      value: err == null ? '—' : `${err.toFixed(1)}%`,
      hint: `429 ${fmtNum(o.status_429 || 0)} · 503 ${fmtNum(o.status_503 || 0)} · 529 ${fmtNum(o.status_529 || 0)}`,
      tone: errTone(o.error_rate),
    },
    {
      label: '首字 p50',
      value: fmtMs(ttft.p50_ms),
      hint: `avg ${fmtMs(ttft.avg_ms)} · ${fmtNum(ttft.samples || 0)} 样本`,
      tone: ttftTone(ttft.p95_ms),
    },
    {
      label: '首字 p95',
      value: fmtMs(ttft.p95_ms),
      hint: `p99 ${fmtMs(ttft.p99_ms)} · 最大 ${fmtMs(ttft.max_ms)}`,
      tone: ttftTone(ttft.p95_ms),
    },
    {
      label: '耗时 p50',
      value: fmtMs(dur.p50_ms),
      hint: `p95 ${fmtMs(dur.p95_ms)} · avg ${fmtMs(dur.avg_ms)}`,
    },
    {
      label: 'QPS',
      value: fmtRate(o.qps?.avg),
      hint: `当前 ${fmtRate(o.qps?.current)} · 峰值 ${fmtRate(o.qps?.peak)}`,
    },
    {
      label: 'TPS',
      value: fmtRate(o.tps?.avg, 1),
      hint: `入 ${fmtNum(o.input_tokens || 0)} / 出 ${fmtNum(o.output_tokens || 0)}`,
    },
    {
      label: '流式占比',
      value: streamPct == null ? '—' : `${streamPct}%`,
      hint: `流式 ${fmtNum(o.stream_requests || 0)}`,
    },
    {
      label: '缓存命中',
      value: hitPct == null ? '—' : fmtHitPct(hitPct),
      hint: `读 ${fmtNum(o.cache_read_tokens || 0)} · 写 ${fmtNum(o.cache_creation_tokens || 0)}`,
    },
    {
      label: '粘性调度',
      value: stickyPct == null ? '—' : fmtHitPct(stickyPct),
      hint: `sticky ${fmtNum(sticky.hits || 0)} / ${fmtNum(sticky.selections || 0)} 次选号`,
    },
  ]

  return (
    <div className='space-y-3'>
      <PanelCard title='服务质量' meta='近 1 小时'>
        {/* 10 格：2 列与 5 列都整除，避免 gap-px 网格尾行漏底色。 */}
        <div className='grid grid-cols-2 gap-px bg-border/60 xl:grid-cols-5'>
          {cells.map((c) => (
            <StatCell
              key={c.label}
              label={c.label}
              value={c.value}
              hint={c.hint}
              valueClassName={TONE_TEXT[c.tone || 'neutral']}
            />
          ))}
        </div>
      </PanelCard>
      {cache && cache.samples > 0 ? (
        <PanelCard
          title='Codex 会话缓存'
          meta={`近 1 小时 · ${fmtNum(cache.samples)} 次调度`}
        >
          <div className='grid grid-cols-2 gap-px bg-border/60 xl:grid-cols-4'>
            <StatCell
              label='原账号复用率'
              value={
                returning
                  ? ((100 * cache.reused) / returning).toFixed(1) + '%'
                  : '—'
              }
              hint={`续接 ${fmtNum(returning)} · 等待 ${fmtNum(cache.waited)}`}
            />
            <StatCell
              label='迁移 / 临时借号'
              value={`${fmtNum(cache.moves)} / ${fmtNum(cache.borrowed)}`}
              hint={`连续切号 ${fmtNum(cache.consecutive)} · 零命中 ${fmtNum(cache.cold)}`}
            />
            <StatCell
              label='官方线程重建'
              value={cache.bridge_samples ? fmtNum(cache.rebuilds) : '—'}
              hint={`备用线程复用 ${fmtNum(cache.warm_backups || 0)} · 采样 ${fmtNum(cache.bridge_samples)}`}
            />
            <StatCell
              label='历史回放估算 · Token'
              value={cache.bridge_samples ? fmtNum(cache.replay_tokens) : '—'}
              hint={
                cache.bridge_samples
                  ? `压缩输入 ${fmtNum(cache.compact_tokens)} Token`
                  : '等待桥接数据'
              }
            />
          </div>
          {Object.keys(cache.reasons).length ||
          Object.keys(cache.threads).length ? (
            <div className='space-y-1 border-t px-4 py-2 text-xs text-muted-foreground'>
              {Object.keys(cache.reasons).length ? (
                <p>切号原因：{causes(cache.reasons)}</p>
              ) : null}
              {Object.keys(cache.threads).length ? (
                <p>重建原因：{causes(cache.threads)}</p>
              ) : null}
            </div>
          ) : null}
        </PanelCard>
      ) : null}
      {models.length ? (
        <PanelCard title='模型请求' meta='近 1 小时'>
          <div className='flex h-8 items-center bg-muted/30 px-4 text-[11px] font-medium text-muted-foreground/80'>
            <div className='flex-[2]'>模型</div>
            <div className='flex-1 text-right'>请求</div>
            <div className='flex-1 text-right'>错误</div>
            <div className='flex-1 text-right'>首字 avg</div>
            <div className='flex-1 text-right'>耗时 avg</div>
          </div>
          {models.map((m) => (
            <div
              key={m.model}
              className='flex h-9 items-center border-t px-4 text-xs'
            >
              <div className='min-w-0 flex-[2] truncate pe-2 font-mono'>
                {m.model}
              </div>
              <div className='flex-1 text-right tabular-nums'>
                {fmtNum(m.requests)}
              </div>
              <div
                className='flex-1 text-right tabular-nums'
                style={m.errors ? { color: 'var(--status-bad)' } : undefined}
              >
                {fmtNum(m.errors)}
              </div>
              <div className='flex-1 text-right tabular-nums'>
                {fmtMs(m.avg_first_token_ms)}
              </div>
              <div className='flex-1 text-right tabular-nums'>
                {fmtMs(m.avg_duration_ms)}
              </div>
            </div>
          ))}
        </PanelCard>
      ) : null}
    </div>
  )
}
