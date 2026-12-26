import { useState, type ReactNode } from 'react'
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { PreflightCheck } from '@/types/panel-cluster'
import type { RuntimeType } from '@/types/panel-vm'
import { ChevronRight } from 'lucide-react'
import { toast } from 'sonner'
import { api, isApiError } from '@/lib/api'
import { importErrorMessage } from '@/lib/import-errors'
import { cn } from '@/lib/utils'
import { vmIdOf } from '@/lib/vm-name'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ChoiceTiles, Segmented } from '@/components/choice-tiles'
import { PlatformChip } from '@/components/platform-chip'
import { meQueryOptions } from '@/features/auth/queries'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { proxiesQueryOptions } from '@/features/proxies/queries'
import {
  CreateExitField,
  useCreateExit,
  type CreateExit,
} from '@/features/vm/create-exit-field'
import {
  KERNELS,
  VM_CREATE_AFTER,
  VM_LOCALES,
  VM_REGION_AUTO,
  VM_REGIONS,
  kernelProfile,
} from '@/features/vm/create-options'
import {
  VM_DISK_GB_MAX,
  VM_DISK_GB_MIN,
  VM_MEMORY_OPTIONS,
  createMachinePayload,
  isMemoryOption,
  normalizeVmConfig,
  type VmMemoryOption,
} from '@/features/vm/machine-spec'
import { preflightChecksFromError } from '@/features/vm/placement'
import {
  PlacementField,
  PreflightCheckList,
  usePlacement,
  type Placement,
} from '@/features/vm/placement-field'
import {
  vmCreateOptionsQueryOptions,
  vmsListQueryOptions,
} from '@/features/vm/queries'
import {
  DockerHardwareFields,
  type DockerHardware,
} from './docker-hardware-fields'

/** 「之后」的 5 档，对齐 index.html `createVmFromPage()` 的派生逻辑。 */
export type CreateVmAfter = 'idle' | 'start' | 'proxy' | 'active' | 'full'

type Platform = 'anthropic' | 'openai'

type CreateVmResponse = {
  id?: string
  vm_id?: string
  vm?: { id?: string }
  start_error?: string
  /** 指定出口在创建瞬间没绑上（被别处占满等）。 */
  proxy_error?: string
}

/**
 * 「之后」→ 三个布尔的派生。index.html `createVmFromPage()`:
 *   start = after !== 'idle'
 *   auto_allocate_proxy = after === 'proxy' || after === 'full'
 *   activate = after === 'active' || after === 'full'
 */
function deriveAfter(after: string) {
  return {
    start: after !== 'idle',
    auto_allocate_proxy: after === 'proxy' || after === 'full',
    activate: after === 'active' || after === 'full',
  }
}

const MEMORY_SHORT: Record<VmMemoryOption, string> = {
  '256m': '256M',
  '512m': '512M',
  '1g': '1G',
  '2g': '2G',
  '4g': '4G',
  '8g': '8G',
  '16g': '16G',
}

type CreateVmResult = { id: string; startError: string; proxyError: string }

/** 创建表单的草稿：表单与规格单读同一份。 */
export interface CreateVmDraft {
  browserEnvironment: boolean
  browserKernel: string
  setBrowserKernel: (value: string) => void
  browserKernels: {
    id: string
    name: string
    version: string
    note?: string
    claude_runtime?: string
  }[]
  randomizeHardware: () => void
  randomizing: boolean
  hardware: DockerHardware
  setHardware: (value: DockerHardware) => void
  isAdmin: boolean
  pinnedAfter?: CreateVmAfter
  platform: Platform
  setPlatform: (next: Platform) => void
  kernel: string
  setKernel: (next: string) => void
  name: string
  setName: (next: string) => void
  typedName: string
  after: string
  setAfter: (next: string) => void
  region: string
  setRegion: (next: string) => void
  locale: string
  setLocale: (next: string) => void
  runtimeType: RuntimeType
  setRuntime: (next: RuntimeType) => void
  memory: string
  setMemory: (next: string) => void
  vcpus: number
  setVcpus: (next: number) => void
  diskGb: number
  setDiskGb: (next: number) => void
  placement: Placement
  exit: CreateExit
  wantsExit: boolean
  create: UseMutationResult<CreateVmResult, Error, void>
  /** 放置预检未通过时禁止提交。 */
  blocked: boolean
  placementChecks: PreflightCheck[]
}

/**
 * 创建槽位的全部草稿状态 + 提交。表单与规格单是同一份草稿的两种呈现，
 * 所以状态放在外层，导入流程把规格单放右栏，弹窗把它省掉。
 *
 * pinnedAfter：传入即固定「之后」档位（导入流程用 idle，创建后保持停止）。
 */
export function useCreateVmDraft({
  pinnedAfter,
  browserEnvironment = false,
  onCreated,
}: {
  pinnedAfter?: CreateVmAfter
  browserEnvironment?: boolean
  onCreated?: (id: string) => void
} = {}): CreateVmDraft {
  const qc = useQueryClient()
  const [browserKernel, setBrowserKernel] = useState('')
  const browserOptions = useQuery({
    queryKey: ['browser-options'],
    queryFn: () =>
      api<{
        kernels: {
          id: string
          name: string
          version: string
          note?: string
          claude_runtime?: string
        }[]
      }>('/api/panel/browser-options'),
    enabled: browserEnvironment,
  })
  const [platform, setPlatform] = useState<Platform>('openai')
  const browserKernels = (browserOptions.data?.kernels || []).filter(
    (k) => platform === 'openai' || k.claude_runtime === 'original-cli-v1'
  )
  const selectedBrowser = browserKernels.some((k) => k.id === browserKernel)
    ? browserKernel
    : browserKernels[0]?.id || ''
  const [kernel, setKernel] = useState<string>(KERNELS[0].id)
  const [name, setName] = useState('')
  const [after, setAfter] = useState<string>(pinnedAfter || 'start')
  const [region, setRegion] = useState<string>(VM_REGION_AUTO)
  const [locale, setLocale] = useState<string>(VM_LOCALES[0][0])
  const [hardware, setHardware] = useState<DockerHardware>({
    resources: browserEnvironment ? { memory: '2g', docker_cpus: 2 } : {},
    identity: {},
  })
  const random = useMutation({
    mutationFn: () =>
      api<DockerHardware>('/api/panel/browser-hardware-draft', {
        method: 'POST',
      }),
    onSuccess: (value) =>
      setHardware((previous) => ({ ...value, resources: previous.resources })),
    onError: (e: Error) => toast.error(e.message),
  })
  const [memoryOverride, setMemoryOverride] = useState<string | null>(null)
  const [vcpusOverride, setVcpusOverride] = useState<number | null>(null)
  const [diskOverride, setDiskOverride] = useState<number | null>(null)

  const me = useQuery(meQueryOptions())
  const createOptions = useQuery(vmCreateOptionsQueryOptions())
  const vmCfg = normalizeVmConfig(createOptions.data?.vm)
  const preferredRuntime: RuntimeType = 'docker'
  const memory = browserEnvironment
    ? hardware.resources.memory || memoryOverride || '2g'
    : (memoryOverride ?? vmCfg.memory)
  const vcpus = vcpusOverride ?? vmCfg.vcpus
  const diskGb = diskOverride ?? vmCfg.disk_gb

  const typedName = name.trim()
  const placement = usePlacement(kernel, preferredRuntime, {
    localOnly: browserEnvironment,
  })
  const runtimeType: RuntimeType = 'docker'
  const exit = useCreateExit(placement.nodeId)
  const wantsExit = browserEnvironment || after !== 'idle'

  const create = useMutation({
    mutationFn: async () => {
      // 纯非 ASCII 名称（如「测试槽」）清洗后为空：不发 id，让后端自动编号。
      const id = typedName ? vmIdOf(typedName) || undefined : undefined
      const nodeId = browserEnvironment ? '' : placement.nodeId
      const data = await api<CreateVmResponse>('/api/panel/vms/create', {
        method: 'POST',
        body: JSON.stringify({
          id,
          ...(typedName ? { name: typedName } : {}),
          kernel: browserEnvironment ? 'ubuntu-24.04' : kernel,
          ...(browserEnvironment
            ? { browser: { kernel: selectedBrowser } }
            : {}),
          ...(!browserEnvironment ? { locale } : {}),
          // 「自动」是纯 UI 哨兵值，不发给后端。
          ...(!browserEnvironment
            ? { region: region === VM_REGION_AUTO ? undefined : region }
            : {}),
          // 并发、权重不在创建时定：后端按设置里的全局默认（Claude / OpenAI 各自）填。
          ...deriveAfter(after),
          ...(browserEnvironment
            ? { start: false, activate: false, auto_allocate_proxy: true }
            : {}),
          platform,
          family: platform === 'openai' ? 'codex' : 'claude',
          ...(nodeId ? { node_id: nodeId } : {}),
          ...(wantsExit && exit.proxyId ? { proxy_id: exit.proxyId } : {}),
          ...createMachinePayload({ runtimeType, memory, vcpus, diskGb }),
          hardware: {
            resources: Object.fromEntries(
              Object.entries(hardware.resources).filter(
                ([, v]) => v !== '' && v !== undefined
              )
            ),
            identity: Object.fromEntries(
              Object.entries(hardware.identity).filter(([, v]) => v !== '')
            ),
          },
        }),
      })
      return {
        id: data.id || data.vm_id || data.vm?.id || id || '',
        startError: data.start_error || '',
        proxyError: data.proxy_error || '',
      }
    },
    onSuccess: async (created) => {
      if (created.proxyError) {
        toast.warning(`出口未绑定：${created.proxyError}`)
      }
      if (created.startError) {
        toast.warning(
          created.id
            ? `已创建 ${created.id}，开机失败：${created.startError}`
            : `已创建，开机失败：${created.startError}`
        )
      } else {
        toast.success(created.id ? `已创建 ${created.id}` : '已创建')
      }
      setName('')
      await Promise.all([
        qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: proxiesQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
      ])
      // 拿不到 id 时不回调：导入流程会把空 id 当成取消选中。
      if (created.id) onCreated?.(created.id)
    },
    onError: (error: Error) => {
      toast.error(importErrorMessage(error))
      // 预检在提交前后可能变了（节点掉线 / 镜像被删），刷新一次让检查项同步。
      if (isApiError(error) && error.code === 'placement_preflight_failed') {
        void placement.preflight.refetch()
      }
    },
  })

  return {
    browserEnvironment,
    browserKernel: selectedBrowser,
    setBrowserKernel,
    browserKernels,
    randomizeHardware: () => random.mutate(),
    randomizing: random.isPending,
    hardware,
    setHardware,
    isAdmin: me.data?.role === 'admin',
    pinnedAfter,
    platform,
    setPlatform,
    kernel,
    setKernel,
    name,
    setName,
    typedName,
    after,
    setAfter,
    region,
    setRegion,
    locale,
    setLocale,
    runtimeType,
    setRuntime: () => {},
    memory,
    setMemory: (next: string) => {
      if (isMemoryOption(next)) {
        setMemoryOverride(next)
        if (browserEnvironment)
          setHardware((value) => ({
            ...value,
            resources: { ...value.resources, memory: next },
          }))
      }
    },
    vcpus,
    setVcpus: (n: number) => setVcpusOverride(n),
    diskGb,
    setDiskGb: (n: number) =>
      setDiskOverride(
        Math.min(VM_DISK_GB_MAX, Math.max(VM_DISK_GB_MIN, Math.round(n)))
      ),
    placement,
    exit,
    wantsExit,
    create,
    blocked:
      placement.blocked ||
      (browserEnvironment &&
        (!selectedBrowser || !!placement.nodeId || !exit.options.length)),
    placementChecks: preflightChecksFromError(create.error),
  }
}

/** Container resource summary; device metadata is edited separately. */
export function machineLine(
  _runtime: RuntimeType,
  memory?: string,
  _vcpus?: number,
  _diskGb?: number
) {
  return `${memory || '默认'} 内存`
}

export type SpecRow = { label: string; value: ReactNode }

/** 右栏规格单：标签左、值右，数值等宽对齐。 */
export function SpecSheet({
  rows,
  className,
}: {
  rows: SpecRow[]
  className?: string
}) {
  return (
    <dl
      className={cn('grid grid-cols-[4.5rem_minmax(0,1fr)] gap-y-2', className)}
    >
      {rows.map((r) => (
        <div key={r.label} className='contents'>
          <dt className='text-xs leading-5 text-muted-foreground'>{r.label}</dt>
          <dd className='min-w-0 text-sm leading-5 break-words tabular-nums'>
            {r.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function draftSpecRows(d: CreateVmDraft): SpecRow[] {
  const node = d.placement.nodeId
    ? d.placement.nodes.find((n) => n.id === d.placement.nodeId)
    : null
  if (d.browserEnvironment)
    return [
      { label: '内存', value: d.hardware.resources.memory || '2g' },
      {
        label: 'CPU',
        value:
          d.hardware.resources.docker_cpus === 0
            ? '不限'
            : String(d.hardware.resources.docker_cpus ?? 2) + ' CPU',
      },
      {
        label: '浏览器',
        value:
          d.browserKernels.find((k) => k.id === d.browserKernel)?.name ||
          '待选择',
      },
      { label: '环境', value: '随绑定代理设置' },
    ]
  return [
    {
      label: '平台',
      value: (
        <PlatformChip kind={d.platform === 'openai' ? 'codex' : 'claude'} />
      ),
    },
    {
      label: '形态',
      value: 'Docker 容器',
    },
    { label: '系统', value: kernelProfile(d.kernel)?.name || d.kernel },
    {
      label: '规格',
      value: machineLine(d.runtimeType, d.memory, d.vcpus, d.diskGb),
    },
    {
      label: '放置',
      value: node ? node.label || node.host : '本机',
    },
    {
      label: '名称',
      value: d.typedName || (
        <span className='text-muted-foreground'>自动编号</span>
      ),
    },
  ]
}

function Section({
  title,
  hint,
  action,
  summary,
  summaryCaution = false,
  children,
}: {
  title: string
  hint?: ReactNode
  action?: ReactNode
  /** 传入后该节默认收起，标题旁显示这一行；点标题再展开配置。 */
  summary?: ReactNode
  summaryCaution?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(summary == null)
  const head = (
    <div className='flex items-baseline justify-between gap-3'>
      {summary == null ? (
        <h4 className='text-sm font-semibold'>{title}</h4>
      ) : (
        <CollapsibleTrigger className='flex min-w-0 flex-1 cursor-pointer items-baseline gap-1.5 rounded-sm text-left outline-none focus-visible:ring-[3px] focus-visible:ring-select-border/40 data-[state=open]:[&_svg]:rotate-90'>
          <ChevronRight className='size-3.5 shrink-0 translate-y-px text-muted-foreground transition-transform duration-150' />
          <span className='text-sm font-semibold'>{title}</span>
          <span
            className={cn(
              'min-w-0 truncate text-sm font-normal tabular-nums',
              open && 'sr-only',
              summaryCaution
                ? 'text-[color:var(--status-caution)]'
                : 'text-muted-foreground'
            )}
          >
            {summary}
          </span>
        </CollapsibleTrigger>
      )}
      {action}
    </div>
  )
  const body = (
    <>
      {hint ? (
        <p className='text-xs leading-relaxed text-muted-foreground'>{hint}</p>
      ) : null}
      {children}
    </>
  )
  if (summary == null) {
    return (
      <section className='space-y-3 border-t pt-5 first:border-t-0 first:pt-0'>
        <div className='space-y-0.5'>
          {head}
          {hint ? (
            <p className='text-xs leading-relaxed text-muted-foreground'>
              {hint}
            </p>
          ) : null}
        </div>
        {children}
      </section>
    )
  }
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className='space-y-3 border-t pt-5 first:border-t-0 first:pt-0'
    >
      {head}
      <CollapsibleContent className='space-y-3'>{body}</CollapsibleContent>
    </Collapsible>
  )
}

/**
 * 创建槽位的表单。顺序即决策顺序：先定账号平台与机器形态，
 * 再定系统与规格，最后才是放置与名称这类可以不管的项。
 *
 * variant=flow：导入流程第 1 步，规格单在页面右栏，按钮是「创建空槽」。
 * variant=dialog：槽位页快捷创建，多一节「创建后」，带取消。
 */
export function CreateVmForm({
  draft: d,
  variant,
  onCancel,
}: {
  draft: CreateVmDraft
  variant: 'flow' | 'dialog'
  onCancel?: () => void
}) {
  if (d.browserEnvironment)
    return (
      <div className='space-y-3'>
        <div className='grid gap-3 sm:grid-cols-2'>
          <Field label='名称'>
            <Input
              aria-label='槽位名称'
              value={d.name}
              onChange={(event) => d.setName(event.target.value)}
              placeholder='留空自动编号'
            />
          </Field>
          <Field label='浏览器内核'>
            <Select value={d.browserKernel} onValueChange={d.setBrowserKernel}>
              <SelectTrigger
                aria-label='浏览器内核与版本'
                disabled={!d.browserKernels.length}
                className='w-full'
              >
                <SelectValue placeholder='尚无可用内核' />
              </SelectTrigger>
              <SelectContent>
                {d.browserKernels.map((kernel) => (
                  <SelectItem key={kernel.id} value={kernel.id}>
                    {kernel.name} · {kernel.version}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className='sm:col-span-2'>
            <CreateExitField exit={d.exit} remote={false} required />
          </div>
        </div>
        <DockerHardwareFields
          creation
          prefix='create-environment'
          value={d.hardware}
          onChange={d.setHardware}
          disabled={d.create.isPending}
        />
        <div className='flex flex-wrap items-center justify-between gap-2 border-t pt-3'>
          <Button
            size='sm'
            variant='outline'
            disabled={d.randomizing}
            onClick={d.randomizeHardware}
          >
            随机设备资料
          </Button>
          <div className='flex gap-2'>
            {onCancel ? (
              <Button size='sm' variant='ghost' onClick={onCancel}>
                取消
              </Button>
            ) : null}
            <Button
              size='sm'
              onClick={() => d.create.mutate()}
              disabled={d.blocked}
              loading={d.create.isPending}
            >
              {variant === 'flow' ? '创建并绑定代理' : '创建容器'}
            </Button>
          </div>
        </div>
      </div>
    )
  const remote = !!d.placement.nodeId

  return (
    <div className='space-y-5'>
      <Section title='系统' hint='客体操作系统，决定槽里的发行版与包管理器。'>
        <ChoiceTiles
          label='客体系统'
          value={d.browserEnvironment ? 'ubuntu-24.04' : d.kernel}
          onChange={d.setKernel}
          className='grid-cols-2 lg:grid-cols-4'
          choices={KERNELS.filter(
            (k) => !d.browserEnvironment || k.id === 'ubuntu-24.04'
          ).map((k) => ({
            value: k.id,
            title: k.name,
            detail: k.feats.slice(0, 2).join(' · '),
          }))}
        />
      </Section>

      <Section
        title='规格'
        summary={machineLine(d.runtimeType, d.memory, d.vcpus, d.diskGb)}
        summaryCaution={d.memory === '256m' || d.memory === '512m'}
        hint='每个账号独立 Docker 容器，可自定义实际资源和设备资料。'
        action={
          d.isAdmin ? (
            <Link
              to='/specs'
              className='text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline'
            >
              修改默认值
            </Link>
          ) : null
        }
      >
        <div className='flex flex-wrap items-end gap-x-6 gap-y-3'>
          <div className='space-y-1.5'>
            <Label id='vm-memory-label'>内存</Label>
            <Segmented
              label='槽位内存'
              value={d.memory as VmMemoryOption}
              onChange={d.setMemory}
              options={VM_MEMORY_OPTIONS.map((id) => ({
                value: id,
                label: MEMORY_SHORT[id],
              }))}
            />
          </div>
        </div>
        {d.memory === '256m' || d.memory === '512m' ? (
          <p className='text-xs text-[color:var(--status-caution)]'>
            低于 1G：常驻 CLI 与官方初装同时运行时可能被 OOM 。
          </p>
        ) : null}
      </Section>

      <Section title='硬件与指纹' hint='留空使用默认资源及自动生成的设备资料。'>
        <DockerHardwareFields
          prefix='create-hardware'
          value={d.hardware}
          onChange={d.setHardware}
        />
      </Section>

      <Section
        title='环境'
        hint='写进槽位的地区标签与系统语言（LANG），时区跟随出口。'
      >
        <div className='space-y-4'>
          <div className='space-y-1.5'>
            <Label>区域</Label>
            <Segmented
              label='区域'
              value={d.region}
              onChange={d.setRegion}
              options={VM_REGIONS.map(([value, label]) => ({ value, label }))}
            />
          </div>
          <div className='space-y-1.5'>
            <Label>语言</Label>
            <Segmented
              label='语言'
              value={d.locale}
              onChange={d.setLocale}
              options={VM_LOCALES.map(([value, label]) => ({
                value,
                label: (
                  <span className='inline-flex items-baseline gap-1.5'>
                    {label}
                    <span className='font-mono text-[11px] opacity-70'>
                      {value.replace('.UTF-8', '')}
                    </span>
                  </span>
                ),
              }))}
            />
          </div>
        </div>
      </Section>

      {d.placement.visible ? (
        <Section title='放置' hint='放到集群节点前会先预检。'>
          <PlacementField
            placement={d.placement}
            kernel={d.kernel}
            runtimeType={d.runtimeType}
          />
        </Section>
      ) : null}

      <Section title='名称'>
        <Input
          aria-label='槽位名称'
          value={d.name}
          onChange={(e) => d.setName(e.target.value)}
          placeholder='留空自动编号，如 vm-08'
          className='max-w-sm'
        />
        <p className='text-xs text-muted-foreground'>
          并发跟随设置里的全局默认（创建后可在槽位详情钉住单槽值），权重为默认
          1。
        </p>
      </Section>

      {variant === 'dialog' && !d.pinnedAfter ? (
        <Section title='创建后'>
          <Field label='接着做'>
            <Select value={d.after} onValueChange={d.setAfter}>
              <SelectTrigger aria-label='创建后'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VM_CREATE_AFTER.map(([v, l]) => (
                  <SelectItem key={v} value={v}>
                    {l}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {d.wantsExit ? (
            <CreateExitField exit={d.exit} remote={remote} />
          ) : null}
        </Section>
      ) : null}

      {d.placementChecks.length ? (
        <div className='space-y-1 rounded-lg border border-[color:var(--status-bad)]/40 p-3'>
          <p className='text-xs text-[color:var(--status-bad)]'>
            目标节点预检未通过：
          </p>
          <PreflightCheckList checks={d.placementChecks} />
        </div>
      ) : null}

      {variant === 'flow' ? (
        <SpecSheet
          rows={draftSpecRows(d)}
          className='rounded-lg border bg-muted/30 p-3 lg:hidden'
        />
      ) : null}

      <div className='flex flex-wrap items-center justify-end gap-2 border-t pt-4'>
        {d.create.error ? (
          <p className='me-auto text-xs text-[color:var(--status-bad)]'>
            {importErrorMessage(d.create.error)}
          </p>
        ) : variant === 'flow' ? (
          <p className='me-auto text-xs text-muted-foreground'>
            创建后在下面绑出口、导入账号。
          </p>
        ) : null}
        {onCancel ? (
          <Button variant='outline' onClick={onCancel}>
            取消
          </Button>
        ) : null}
        <Button
          onClick={() => d.create.mutate()}
          disabled={d.create.isPending || d.blocked}
          loading={d.create.isPending}
        >
          {variant === 'flow' ? '创建空槽' : '创建'}
        </Button>
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className='space-y-1.5'>
      <Label>{label}</Label>
      {children}
    </div>
  )
}
