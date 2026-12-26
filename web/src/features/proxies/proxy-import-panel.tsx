import { useMemo, useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { VmProxySnap } from '@/types/panel-vm'
import { House, Import, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { detectProxyImportFormat } from '../../../../src/lib/vm/proxy-import-format.mjs'
import {
  prepareProxyImport,
  proxyYamlNodes,
  readProxyYamlFile,
} from './proxy-import-file'
import { ProxyPanel } from './proxy-panel'
import {
  ProxyRouteField,
  relayOptions,
  type RouteMode,
} from './proxy-route-field'
import { useRefreshProxies } from './queries'

type ImportResult = {
  added?: number
  skipped?: number
  skip_details?: { line?: string; reason?: string }[]
}

type ImportOutcome = {
  added: number
  duplicates: string[]
  parseFailed: number
  /** skip_details 只回前 20 条，多出来的只知道数量。 */
  unlisted: number
  skipped: number
}

function outcomeOf(data: ImportResult): ImportOutcome {
  const details = data.skip_details || []
  return {
    added: Number(data.added ?? 0),
    // duplicate 的 line 由网关拼成 host:port，不含账密，可以展示。
    duplicates: details
      .filter((d) => d.reason === 'duplicate' && d.line)
      .map((d) => String(d.line)),
    // parse_failed 的 line 是原始输入，可能带账密 —— 只报数量，不回显。
    parseFailed: details.filter((d) => d.reason === 'parse_failed').length,
    unlisted: Math.max(0, Number(data.skipped ?? 0) - details.length),
    skipped: Number(data.skipped ?? 0),
  }
}

/** 与网关 importLines() 的跳过规则一致：空行与 `#` 注释行不算。 */
function countLines(raw: string): number {
  return raw.split(/\r?\n/).filter((l) => {
    const t = l.trim()
    return t && !t.startsWith('#')
  }).length
}

export function ProxyImportPanel({
  hasLocal,
  proxies,
}: {
  hasLocal: boolean
  proxies?: VmProxySnap[]
}) {
  const refresh = useRefreshProxies()
  const [raw, setRaw] = useState('')
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null)
  const [format, setFormat] = useState<'lines' | 'yaml'>('lines')
  const [routeMode, setRouteMode] = useState<RouteMode>('direct')
  const [relayId, setRelayId] = useState('')
  const relays = relayOptions(proxies || [])
  const invalidRoute =
    routeMode === 'pool_proxy' && !relays.some((p) => p.id === relayId)
  const [selectedIndexes, setSelectedIndexes] = useState<number[]>([])
  const [filename, setFilename] = useState('')
  const [reading, setReading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const lines = countLines(raw)
  const yamlNodes = useMemo(
    () => (format === 'yaml' ? proxyYamlNodes(raw) : []),
    [format, raw]
  )
  const allSelected =
    yamlNodes.length > 0 && selectedIndexes.length === yamlNodes.length

  const importPx = useMutation({
    mutationFn: () =>
      api<ImportResult>('/api/panel/proxies/import', {
        method: 'POST',
        body: JSON.stringify({
          ...prepareProxyImport(raw, format),
          route_mode: routeMode,
          relay_proxy_id: routeMode === 'pool_proxy' ? relayId : undefined,
          selected_indexes: selectedIndexes,
        }),
      }),
    onSuccess: async (data) => {
      const next = outcomeOf(data)
      setOutcome(next)
      setRaw('')
      setFilename('')
      setSelectedIndexes([])
      if (next.added) toast.success(`已导入 ${next.added} 条`)
      else toast.warning('没有新增代理')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const addLocal = useMutation({
    mutationFn: () =>
      api<{ created?: boolean }>('/api/panel/proxies/local', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: async (data) => {
      toast.success(data.created ? '已添加本地代理' : '本地代理已存在')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const submit = () => {
    if (!lines || invalidRoute || importPx.isPending || reading) return
    importPx.mutate()
  }

  async function selectFile(file: File) {
    setReading(true)
    setOutcome(null)
    try {
      const text = await readProxyYamlFile(file)
      setRaw(text)
      setFormat(detectProxyImportFormat(text, 'yaml'))
      setSelectedIndexes(proxyYamlNodes(text).map((node) => node.index))
      setFilename(file.name)
    } catch (error) {
      setRaw('')
      setFilename('')
      toast.error(error instanceof Error ? error.message : '无法读取 YAML 文件')
    } finally {
      setReading(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }

  return (
    <ProxyPanel
      title='添加代理'
      plain
      meta={
        <span className='text-xs text-muted-foreground tabular-nums'>
          {format === 'yaml'
            ? 'YAML 配置'
            : lines
              ? `${lines} 行待导入`
              : '每行一条'}
        </span>
      }
    >
      <div className='mb-3 flex flex-wrap items-center gap-2'>
        <Button
          size='sm'
          variant={format === 'lines' ? 'secondary' : 'ghost'}
          aria-pressed={format === 'lines'}
          disabled={importPx.isPending || reading}
          onClick={() => {
            setFormat('lines')
            setOutcome(null)
          }}
        >
          SOCKS5 列表
        </Button>
        <Button
          size='sm'
          variant={format === 'yaml' ? 'secondary' : 'ghost'}
          aria-pressed={format === 'yaml'}
          disabled={importPx.isPending || reading}
          onClick={() => {
            setFormat('yaml')
            setOutcome(null)
          }}
        >
          YAML 配置
        </Button>
        <input
          ref={fileInput}
          type='file'
          accept='.yaml,.yml,application/yaml,text/yaml'
          aria-label='选择代理 YAML 文件'
          className='sr-only'
          tabIndex={-1}
          disabled={importPx.isPending || reading}
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) void selectFile(file)
          }}
        />
        <Button
          size='sm'
          variant='outline'
          disabled={importPx.isPending || reading}
          loading={reading}
          onClick={() => fileInput.current?.click()}
        >
          <Upload aria-hidden='true' />
          选择 YAML 文件
        </Button>
        {filename ? (
          <span
            className='max-w-48 truncate text-xs text-muted-foreground'
            title={filename}
          >
            {filename}
          </span>
        ) : null}
      </div>
      {format === 'yaml' || proxies ? (
        <div className='mb-3'>
          <ProxyRouteField
            mode={routeMode}
            onMode={setRouteMode}
            relayId={relayId}
            onRelay={setRelayId}
            relays={proxies ? relays : undefined}
          />
        </div>
      ) : null}
      {format === 'yaml' && yamlNodes.length > 0 ? (
        <fieldset className='mb-3 max-h-36 overflow-auto rounded-md border p-2 text-xs'>
          <legend className='px-1 text-muted-foreground'>
            选择导入节点（{selectedIndexes.length}/{yamlNodes.length}）
          </legend>
          <div className='flex items-center justify-end pb-1'>
            <button
              type='button'
              className='underline underline-offset-2'
              onClick={() => {
                setSelectedIndexes(
                  allSelected ? [] : yamlNodes.map((node) => node.index)
                )
              }}
            >
              {allSelected ? '取消全选' : '全选'}
            </button>
          </div>
          {yamlNodes.map((node) => (
            <label
              key={node.index}
              className='flex min-h-6 items-center gap-2 py-0.5'
            >
              <input
                type='checkbox'
                checked={selectedIndexes.includes(node.index)}
                onChange={() =>
                  setSelectedIndexes((current) =>
                    current.includes(node.index)
                      ? current.filter((item) => item !== node.index)
                      : [...current, node.index]
                  )
                }
              />
              <span className='min-w-0 flex-1 truncate'>{node.name}</span>
              <span className='shrink-0 text-muted-foreground'>
                {[node.protocol.toUpperCase(), node.server]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <label htmlFor='proxy-import' className='sr-only'>
        代理配置内容，自动识别 YAML 或 SOCKS5
      </label>
      <Textarea
        id='proxy-import'
        value={raw}
        disabled={importPx.isPending || reading}
        onChange={(event) => {
          setRaw(event.target.value)
          setFormat(detectProxyImportFormat(event.target.value))
          setSelectedIndexes(
            proxyYamlNodes(event.target.value).map((node) => node.index)
          )
          setFilename('')
          if (outcome) setOutcome(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            submit()
          }
        }}
        rows={8}
        spellCheck={false}
        autoComplete='off'
        placeholder={
          format === 'yaml'
            ? 'proxies:\n  - name: 我的节点\n    type: vless\n    server: example.com\n    port: 443\n    uuid: ...'
            : '可直接粘贴 YAML 文件内容，自动识别；也支持 SOCKS5 地址：\nhost:port\nsocks5://user:pass@host:port'
        }
        className='field-host min-h-40 resize-y text-xs leading-relaxed'
      />
      <p className='mt-1.5 text-[11px] text-muted-foreground'>
        {format === 'yaml'
          ? '支持 SOCKS5、HTTP、VLESS / Reality、VMess、Trojan、SS。仅新增节点，不更换已有槽位出口；文件上限 1 MiB。'
          : '直接粘贴文件内容即可自动识别 YAML / SOCKS5，无需先切换格式。也支持 host:port:user:pass。'}
      </p>
      <div className='mt-3 flex flex-wrap items-center gap-2'>
        <Button
          size='sm'
          onClick={submit}
          disabled={
            !lines ||
            invalidRoute ||
            (format === 'yaml' &&
              yamlNodes.length > 0 &&
              selectedIndexes.length === 0) ||
            importPx.isPending ||
            reading
          }
          loading={importPx.isPending}
          title='Ctrl / ⌘ + Enter'
        >
          <Import aria-hidden='true' />
          {format === 'yaml'
            ? '导入 YAML 节点'
            : `导入${lines ? ` ${lines} 条` : ''}`}
        </Button>
        <Button
          size='sm'
          variant='outline'
          onClick={() => addLocal.mutate()}
          disabled={addLocal.isPending || hasLocal}
          loading={addLocal.isPending}
          title='本地代理：不走 SOCKS5，槽位经所在 VPS（本机或集群节点）自身出口出站。每台 VPS 一条，绑定额度按机器单独计'
        >
          <House aria-hidden='true' />
          {hasLocal ? '已有本地代理' : '本地代理'}
        </Button>
      </div>
      {outcome ? <ImportSummary outcome={outcome} /> : null}
    </ProxyPanel>
  )
}

function ImportSummary({ outcome }: { outcome: ImportOutcome }) {
  const { added, duplicates, parseFailed, unlisted, skipped } = outcome
  return (
    <div
      role='status'
      className='mt-3 space-y-1 rounded-lg bg-muted/50 px-3 py-2 text-xs'
    >
      <div className='flex flex-wrap gap-x-3 gap-y-0.5 tabular-nums'>
        <span>
          新增 <b className='font-semibold'>{added}</b>
        </span>
        {skipped ? <span>跳过 {skipped}</span> : null}
        {parseFailed ? (
          <span className='text-[color:var(--status-bad)]'>
            无法解析 {parseFailed}
          </span>
        ) : null}
        {unlisted ? (
          <span className='text-muted-foreground'>另跳过 {unlisted}</span>
        ) : null}
      </div>
      {duplicates.length ? (
        <p className='field-host truncate text-[11px] text-muted-foreground'>
          {duplicates.join('  ')}
        </p>
      ) : null}
    </div>
  )
}
