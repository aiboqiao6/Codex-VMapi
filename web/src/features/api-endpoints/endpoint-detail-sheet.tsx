import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  ApiEndpoint,
  ApiEndpointPreset,
  ApiKeyEntry,
  ApiModelEntry,
} from '@/types/panel-api-endpoints'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { apiEndpointsQueryOptions } from '@/features/api-endpoints/queries'
import { usageQueryDraft, usageQueryPayload } from './provider-usage-config'
import { ProviderUsageFields } from './provider-usage-fields'

type EndpointKind = 'openai' | 'custom'
type Protocol = 'openai'
type EpAuthScheme = 'x_api_key' | 'authorization_bearer'

const KIND_FALLBACK_LABEL: Record<EndpointKind, string> = {
  openai: 'OpenAI 官方',
  custom: '自定义',
}

type ModelDraft = {
  name: string
  alias: string
  image: boolean
  thinking: string
}

export function EndpointDetailSheet({
  open,
  endpoint,
  presets,
  onOpenChange,
}: {
  open: boolean
  endpoint: ApiEndpoint | null
  presets: ApiEndpointPreset[]
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side='right'
        className='w-[95vw] overflow-y-auto sm:w-[560px] sm:max-w-none md:w-[720px] lg:w-[820px]'
      >
        {open ? (
          <EndpointForm
            key={endpoint?.id ?? 'create'}
            endpoint={endpoint}
            presets={presets}
            onOpenChange={onOpenChange}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function EndpointForm({
  endpoint,
  presets,
  onOpenChange,
}: {
  endpoint: ApiEndpoint | null
  presets: ApiEndpointPreset[]
  onOpenChange: (open: boolean) => void
}) {
  const qc = useQueryClient()
  const capabilities = useQuery(apiEndpointsQueryOptions())
  const supportsDetails = capabilities.data?.provider_details_version === 1
  const isEdit = !!endpoint
  const [kind, setKind] = useState<EndpointKind>(
    endpoint?.kind === 'custom' ? 'custom' : 'openai'
  )
  const [protocol, setProtocol] = useState<Protocol>(
    (endpoint?.protocol as Protocol) ||
      (presetFor(presets, kind).protocol as Protocol)
  )
  const authScheme: EpAuthScheme = 'authorization_bearer'
  const [wireApi, setWireApi] = useState<'auto' | 'responses' | 'chat'>(
    endpoint?.wire_api || 'auto'
  )
  const [name, setName] = useState(
    endpoint?.name || presetFor(presets, kind).label
  )
  const [baseUrl, setBaseUrl] = useState(
    endpoint?.base_url || presetFor(presets, kind).base_url
  )
  const [website, setWebsite] = useState(endpoint?.website_url || '')
  const [usageQuery, setUsageQuery] = useState(() =>
    usageQueryDraft(endpoint?.usage_query)
  )
  const [prefix, setPrefix] = useState(endpoint?.prefix || '')
  const [priority, setPriority] = useState(String(endpoint?.priority ?? 0))
  const [headersText, setHeadersText] = useState(
    endpoint ? JSON.stringify(endpoint.headers || {}, null, 2) : ''
  )
  const [models, setModels] = useState<ModelDraft[]>(
    modelsFromEndpoint(endpoint)
  )
  const [newKey, setNewKey] = useState('')
  const [newProxy, setNewProxy] = useState('')
  const keys = endpoint?.api_key_entries || []

  const refresh = () =>
    qc.invalidateQueries({ queryKey: apiEndpointsQueryOptions().queryKey })

  const applyKind = (nextKind: EndpointKind) => {
    const nextPreset = presetFor(presets, nextKind)
    const prevPreset = presetFor(presets, kind)
    setKind(nextKind)
    if (nextKind !== 'custom') {
      setBaseUrl(nextPreset.base_url)
      setProtocol((nextPreset.protocol as Protocol) || 'openai')
    }
    // 名称为空、或仍是「自动填充」态时才跟着类型联动；用户改过名字就不再覆盖
    const autoNames = [prevPreset.label, 'api', '']
    if (autoNames.includes(name.trim())) {
      setName(nextKind === 'custom' ? '' : nextPreset.label)
    }
  }

  const fetchModels = useMutation({
    mutationFn: async (): Promise<{
      models?: ApiModelEntry[]
      fetched?: number
      item?: ApiEndpoint
    }> => {
      if (!isEdit) {
        const key = newKey.trim()
        if (!key) throw new Error('先填上游 key')
        return api<{ models?: ApiModelEntry[] }>(
          '/api/panel/api-endpoints/fetch-models',
          {
            method: 'POST',
            body: JSON.stringify({
              kind,
              protocol,
              base_url: baseUrl.trim(),
              api_key: key,
              proxy_url: newProxy.trim(),
              auth_scheme: authScheme,
            }),
          }
        )
      }
      return api<{ fetched?: number; item?: ApiEndpoint }>(
        `/api/panel/api-endpoints/${encodeURIComponent(endpoint!.id)}/fetch-models`,
        { method: 'POST', body: JSON.stringify({ apply: true }) }
      )
    },
    onSuccess: async (data) => {
      if (!isEdit) {
        const fetched = data.models || []
        setModels(
          fetched.length
            ? fetched.map((m: ApiModelEntry) => ({
                name: m.name || '',
                alias: m.alias || '',
                image: !!m.image,
                thinking: (m.thinking?.levels || []).join(','),
              }))
            : modelsFromEndpoint(null)
        )
        toast.success(`拉到 ${fetched.length} 个模型`)
      } else {
        setModels(modelsFromEndpoint(data.item ?? null))
        toast.success(
          `拉到 ${data.fetched ?? data.item?.models?.length ?? 0} 个模型`
        )
        await refresh()
      }
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => {
      if (!endpoint) {
        return api('/api/panel/api-endpoints', {
          method: 'POST',
          body: JSON.stringify(body),
        })
      }
      return api(
        `/api/panel/api-endpoints/${encodeURIComponent(endpoint.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
        }
      )
    },
    onSuccess: async () => {
      toast.success(isEdit ? '已保存' : '供应商已添加')
      onOpenChange(false)
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const addKey = useMutation({
    mutationFn: (body: { api_key: string; proxy_url: string }) => {
      if (!endpoint) throw new Error('地址不存在')
      return api(
        `/api/panel/api-endpoints/${encodeURIComponent(endpoint.id)}/keys`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        }
      )
    },
    onSuccess: async () => {
      toast.success('key 已加入')
      setNewKey('')
      setNewProxy('')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const removeKey = useMutation({
    mutationFn: (kid: string) => {
      if (!endpoint) throw new Error('地址不存在')
      return api(
        `/api/panel/api-endpoints/${encodeURIComponent(endpoint.id)}/keys/${encodeURIComponent(kid)}`,
        {
          method: 'DELETE',
        }
      )
    },
    onSuccess: async () => {
      toast.success('已删除 key')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const pending = save.isPending || addKey.isPending || removeKey.isPending

  return (
    <>
      <SheetHeader className='pb-2'>
        <SheetTitle>{isEdit ? '编辑供应商' : '添加供应商'}</SheetTitle>
        <SheetDescription>
          {isEdit
            ? endpoint?.name || endpoint?.id
            : '选择官方预设或自定义兼容服务，填写地址、API Key 和模型。'}
        </SheetDescription>
      </SheetHeader>
      {!supportsDetails ? (
        <p
          role='alert'
          className='mx-4 rounded-md border p-3 text-xs text-muted-foreground'
        >
          当前运行后端尚未加载供应商资料更新，暂不能保存官网和额度配置。更新文件准备完成后，后端生效时间由你安排。
        </p>
      ) : null}
      <div className='space-y-6 pb-8'>
        <section className='space-y-3'>
          <h3 className='text-sm font-medium'>基本信息</h3>
          <Field label='供应商预设'>
            <Select
              value={kind}
              onValueChange={(value) => applyKind(value as EndpointKind)}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(presets.length
                  ? presets
                  : (['openai', 'custom'] as EndpointKind[]).map((k) => ({
                      kind: k,
                      label: KIND_FALLBACK_LABEL[k],
                    }))
                ).map((p) => (
                  <SelectItem key={p.kind} value={p.kind}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label='名称'>
            <Input
              aria-label='供应商名称'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder='api'
            />
          </Field>
          <Field label='官网'>
            <Input
              type='url'
              aria-label='供应商官网'
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              placeholder='https://example.com（可选）'
            />
          </Field>
          <Field label='Base URL'>
            <Input
              type='url'
              readOnly={kind !== 'custom'}
              aria-label='供应商 Base URL'
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder='https://api.example.com'
            />
          </Field>
          {kind === 'custom' ? (
            <Field label='协议'>
              <Select
                value={protocol}
                onValueChange={(value) => setProtocol(value as Protocol)}
              >
                <SelectTrigger className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='openai'>OpenAI 兼容</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          ) : null}
          <Field label='前缀'>
            <Input
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
              placeholder='可选'
            />
          </Field>
          <Field label='优先级'>
            <Input
              type='number'
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            />
          </Field>
          <Field label='接口格式'>
            <Select
              value={wireApi}
              onValueChange={(value) => setWireApi(value as typeof wireApi)}
            >
              <SelectTrigger className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='auto'>
                  跟随请求 · Responses / Chat Completions
                </SelectItem>
                <SelectItem value='responses'>
                  Responses · /v1/responses
                </SelectItem>
                <SelectItem value='chat'>
                  Chat Completions · /v1/chat/completions
                </SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label='Headers（JSON）'>
            <Textarea
              className='font-mono text-xs'
              rows={4}
              value={headersText}
              onChange={(e) => setHeadersText(e.target.value)}
              placeholder='{"x-client-name":"…"}'
            />
          </Field>
        </section>

        <ProviderUsageFields
          value={usageQuery}
          onChange={setUsageQuery}
          preview={
            endpoint
              ? { endpoint_id: endpoint.id, base_url: baseUrl.trim() }
              : {
                  base_url: baseUrl.trim(),
                  api_key: newKey.trim(),
                  proxy_url: newProxy.trim(),
                }
          }
        />
        <section className='space-y-3'>
          <h3 className='text-sm font-medium'>API Key</h3>
          {isEdit ? (
            keys.length ? (
              <div className='space-y-2'>
                {keys.map((entry) => (
                  <KeyRow
                    key={entry.id}
                    entry={entry}
                    busy={pending}
                    onRemove={() => removeKey.mutate(entry.id)}
                  />
                ))}
              </div>
            ) : (
              <p className='text-xs text-muted-foreground'>还没有 key</p>
            )
          ) : null}
          <div className='grid gap-2 sm:grid-cols-2'>
            <Field label={isEdit ? '新 key' : '上游 key'}>
              <Input
                id='api_key'
                name='api_key'
                type='password'
                autoComplete='off'
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder='sk-…'
              />
            </Field>
            <Field label='代理'>
              <Input
                value={newProxy}
                onChange={(e) => setNewProxy(e.target.value)}
                placeholder='socks5://… 可选'
              />
            </Field>
          </div>
          {isEdit ? (
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={pending}
              onClick={() => {
                const api_key = newKey.trim()
                if (!api_key) {
                  toast.error('先填上游 key')
                  return
                }
                addKey.mutate({ api_key, proxy_url: newProxy.trim() })
              }}
            >
              加 key
            </Button>
          ) : (
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={fetchModels.isPending}
              loading={fetchModels.isPending}
              onClick={() => fetchModels.mutate()}
            >
              获取模型
            </Button>
          )}
        </section>

        <section className='space-y-3'>
          <div className='flex items-center justify-between gap-2'>
            <h3 className='text-sm font-medium'>模型</h3>
            <div className='flex items-center gap-2'>
              {isEdit ? (
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  disabled={fetchModels.isPending || keys.length === 0}
                  loading={fetchModels.isPending}
                  onClick={() => fetchModels.mutate()}
                >
                  获取模型
                </Button>
              ) : null}
              <Button
                type='button'
                size='sm'
                variant='ghost'
                onClick={() =>
                  setModels((rows) => [
                    ...rows,
                    { name: '', alias: '', image: false, thinking: '' },
                  ])
                }
              >
                加一行
              </Button>
            </div>
          </div>
          {models.length ? (
            <div className='space-y-2'>
              {models.map((row, index) => (
                <ModelRow
                  key={index}
                  row={row}
                  onChange={(next) =>
                    setModels((rows) =>
                      rows.map((item, i) =>
                        i === index ? { ...item, ...next } : item
                      )
                    )
                  }
                  onRemove={() =>
                    setModels((rows) => rows.filter((_, i) => i !== index))
                  }
                />
              ))}
            </div>
          ) : (
            <p className='text-xs text-muted-foreground'>
              还没有模型。点「加一行」补 alias。
            </p>
          )}
        </section>
      </div>
      <SheetFooter>
        <Button
          type='button'
          disabled={pending || !supportsDetails}
          onClick={() => {
            const headers = parseHeadersJson(headersText)
            if (!headers) {
              toast.error('Headers 不是合法 JSON')
              return
            }
            const api_key = newKey.trim()
            const body: Record<string, unknown> = {
              kind,
              protocol,
              name: name.trim() || 'api',
              base_url: baseUrl.trim(),
              website_url: website.trim(),
              usage_query: usageQueryPayload(usageQuery),
              prefix: prefix.trim(),
              priority: Number(priority || 0),
              disable_cooling: true,
              wire_api: wireApi,
              auth_scheme: authScheme,
              headers,
              models: collectModels(models),
            }
            if (!isEdit && !api_key) {
              toast.error('请填写上游 API Key')
              return
            }
            if (!isEdit) {
              body.api_key_entries = api_key
                ? [{ api_key, proxy_url: newProxy.trim() }]
                : []
            }
            save.mutate(body)
          }}
        >
          {isEdit ? '保存供应商' : '添加供应商'}
        </Button>
      </SheetFooter>
    </>
  )
}

function KeyRow({
  entry,
  busy,
  onRemove,
}: {
  entry: ApiKeyEntry
  busy: boolean
  onRemove: () => void
}) {
  return (
    <div className='flex flex-wrap items-center gap-2 rounded-md border px-3 py-2'>
      <span className='font-mono text-xs'>{entry.id}</span>
      <span className='font-mono text-xs text-muted-foreground'>
        {entry.api_key ||
          (entry.key_suffix ? `••••${entry.key_suffix}` : '••••••••')}
      </span>
      {entry.disabled ? (
        <span className='text-xs text-muted-foreground'>停用</span>
      ) : null}
      <Button
        type='button'
        size='sm'
        variant='ghost'
        className='ms-auto'
        disabled={busy}
        onClick={onRemove}
      >
        删
      </Button>
    </div>
  )
}

function ModelRow({
  row,
  onChange,
  onRemove,
}: {
  row: ModelDraft
  onChange: (next: Partial<ModelDraft>) => void
  onRemove: () => void
}) {
  return (
    <div className='flex flex-wrap items-center gap-2'>
      <Input
        className='min-w-[8rem] flex-1'
        placeholder='上游 name'
        value={row.name}
        onChange={(e) => onChange({ name: e.target.value })}
      />
      <Input
        className='min-w-[8rem] flex-1'
        placeholder='alias'
        value={row.alias}
        onChange={(e) => onChange({ alias: e.target.value })}
      />
      <label className='flex items-center gap-1.5 text-sm'>
        <Checkbox
          checked={row.image}
          onCheckedChange={(value) => onChange({ image: value === true })}
        />
        图
      </label>
      <Input
        className='min-w-[10rem] flex-1'
        placeholder='thinking levels'
        value={row.thinking}
        onChange={(e) => onChange({ thinking: e.target.value })}
      />
      <Button type='button' size='sm' variant='ghost' onClick={onRemove}>
        删
      </Button>
    </div>
  )
}

function Field({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className='space-y-1'>
      <Label>{label}</Label>
      {children}
    </div>
  )
}

/** 官方预设联动（地址/协议随类型自动填充），custom 兜底为空地址 + anthropic。 */
function presetFor(
  presets: ApiEndpointPreset[],
  kind: string
): { kind: string; label: string; base_url: string; protocol: string } {
  const found = presets.find((p) => p.kind === kind)
  if (found) return found
  if (kind === 'custom')
    return {
      kind: 'custom',
      label: '自定义',
      base_url: '',
      protocol: 'openai',
    }
  if (kind === 'openai')
    return {
      kind: 'openai',
      label: 'OpenAI 官方',
      base_url: 'https://api.openai.com',
      protocol: 'openai',
    }
  return {
    kind: 'openai',
    label: 'OpenAI 官方',
    base_url: 'https://api.openai.com',
    protocol: 'openai',
  }
}

function modelsFromEndpoint(endpoint: ApiEndpoint | null): ModelDraft[] {
  const models = endpoint?.models || []
  if (!models.length)
    return [{ name: '', alias: '', image: false, thinking: '' }]
  return models.map((model) => ({
    name: model.name || '',
    alias: model.alias || '',
    image: !!model.image,
    thinking: (model.thinking?.levels || []).join(','),
  }))
}

function collectModels(rows: ModelDraft[]): ApiModelEntry[] {
  const out: ApiModelEntry[] = []
  for (const row of rows) {
    const name = row.name.trim()
    const alias = row.alias.trim() || name
    if (!name || !alias) continue
    const levels = row.thinking.split(/[,\s]+/).filter(Boolean)
    const entry: ApiModelEntry = { name, alias }
    if (row.image) entry.image = true
    if (levels.length) entry.thinking = { levels }
    out.push(entry)
  }
  return out
}

function parseHeadersJson(raw: string): Record<string, string> | null {
  const text = raw.trim()
  if (!text) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null
    return parsed as Record<string, string>
  } catch {
    return null
  }
}
