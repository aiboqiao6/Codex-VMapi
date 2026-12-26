import { useDeferredValue, useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, ExternalLink, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { copyText } from '@/lib/clipboard'
import { apiBase } from '@/lib/session'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { PageHeader } from '@/components/page-header'
import { errorMessage, QueryGate } from '@/components/query-gate'
import {
  CardEditor,
  type CardEdit,
  type Editor,
  PasswordDialog,
} from './dialogs'
import { qualityLabels, type Quality } from './quality'
import { ReplaceTotpDialog } from './replace-totp-dialog'

const endpoint = '/api/panel/account-cards'
const listKey = ['panel', 'account-cards', 'list'] as const

type AccountCard = {
  id: number
  account: string
  plan: string
  quality: Quality
  code: string
  mailboxes: { id: number; email: string }[]
}

type Page = {
  items: AccountCard[]
  plans: string[]
  total: number
  offset: number
  page_size: number
  totp_expires_at: number
  server_time: number
}

function forbidden(error: unknown) {
  return error instanceof ApiError && [401, 403].includes(error.status)
}

function expiresOnClient(page: Page, receivedAt: number) {
  return receivedAt + page.totp_expires_at - page.server_time
}

async function copy(value: string, label: string) {
  if (await copyText(value)) toast.success(label + '已复制')
  else toast.error('复制失败，请手动选择文本')
}

export function AccountCardsPage() {
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const q = useDeferredValue(search.trim())
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [passwordCard, setPasswordCard] = useState<AccountCard | null>(null)
  const [totpCard, setTotpCard] = useState<AccountCard | null>(null)
  const [deleteMode, setDeleteMode] = useState<'selected' | 'degraded' | null>(
    null
  )
  const [now, setNow] = useState(Date.now)
  const list = useQuery({
    queryKey: [...listKey, offset, q],
    queryFn: ({ signal }) =>
      api<Page>(
        endpoint + '?' + new URLSearchParams({ offset: String(offset), q }),
        { signal }
      ),
    staleTime: 0,
    gcTime: 0,
    retry: (failures, error) => !forbidden(error) && failures < 1,
    refetchOnWindowFocus: true,
    refetchInterval: ({ state }) => {
      if (forbidden(state.error)) return false
      if (state.status === 'error')
        return state.data?.items.length ? 5000 : false
      if (!state.data?.items.length) return false
      return Math.max(
        200,
        expiresOnClient(state.data, state.dataUpdatedAt) + 100 - Date.now()
      )
    },
  })
  const data = forbidden(list.error) ? undefined : list.data
  const items = data?.items ?? []
  const hasItems = items.length > 0
  useEffect(() => {
    if (!hasItems) return
    const update = () => setNow(Date.now())
    const timer = window.setInterval(update, 500)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [hasItems])
  const seconds = data
    ? Math.max(
        0,
        Math.min(
          30,
          Math.ceil((expiresOnClient(data, list.dataUpdatedAt) - now) / 1000)
        )
      )
    : 0
  const fullySelected = hasItems && items.every((item) => selected.has(item.id))
  const partlySelected = items.some((item) => selected.has(item.id))

  function select(ids: number[], checked: boolean) {
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  async function run(action: () => Promise<void>) {
    setBusy(true)
    try {
      await action()
      await client.invalidateQueries({ queryKey: listKey })
    } catch (error) {
      toast.error(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  function change(ids: number[], patch: { plan?: string; quality?: Quality }) {
    return api<{ updated: number }>(endpoint, {
      method: 'PATCH',
      body: JSON.stringify({ ids, ...patch }),
    })
  }

  function save(edit: CardEdit) {
    void run(async () => {
      if (edit.kind === 'import') {
        const report = await api<{
          imported: number
          duplicates: number
          ignored: number
        }>(endpoint + '/import', {
          method: 'POST',
          body: JSON.stringify({ plan: edit.plan, text: edit.text }),
        })
        toast.success(
          '导入 ' +
            report.imported +
            ' 条，跳过重复 ' +
            report.duplicates +
            ' 条，忽略无关 ' +
            report.ignored +
            ' 行'
        )
        setOffset(0)
      } else if (edit.kind === 'mailbox') {
        await api(endpoint + '/' + edit.id + '/mailboxes', {
          method: 'POST',
          body: JSON.stringify({ text: edit.text }),
        })
        toast.success('邮箱已保存')
      } else {
        const patch =
          edit.kind === 'plan' ? { plan: edit.plan } : { quality: edit.quality }
        const { updated } = await change([...selected], patch)
        toast.success('已更新 ' + updated + ' 个账号')
      }
      setEditor(null)
    })
  }

  function remove() {
    void run(async () => {
      const degraded = deleteMode === 'degraded'
      const { deleted } = await api<{ deleted: number }>(
        endpoint + (degraded ? '/degraded' : ''),
        {
          method: 'DELETE',
          body: degraded ? undefined : JSON.stringify({ ids: [...selected] }),
        }
      )
      setSelected(new Set())
      setDeleteMode(null)
      toast.success('已删除 ' + deleted + ' 个账号')
    })
  }

  if (forbidden(list.error))
    return (
      <PageHeader title='账号卡密管理'>
        <QueryGate loading={false} error={list.error}>
          {null}
        </QueryGate>
      </PageHeader>
    )

  return (
    <PageHeader
      title='账号卡密管理'
      extra={
        <Button onClick={() => setEditor({ kind: 'import' })} disabled={busy}>
          <ArrowDownToLine aria-hidden='true' />
          批量导入
        </Button>
      }
      fluid
    >
      <div className='mb-3 flex flex-wrap items-center gap-2'>
        <Input
          aria-label='搜索账号'
          className='w-full sm:w-64'
          placeholder='搜索账号'
          value={search}
          maxLength={256}
          onChange={(event) => {
            setSearch(event.target.value)
            setOffset(0)
          }}
        />
        <span className='text-sm text-muted-foreground'>
          已选 {selected.size} 个
        </span>
        <Button
          size='sm'
          variant='outline'
          disabled={!selected.size || busy}
          onClick={() => setEditor({ kind: 'plan' })}
        >
          修改套餐
        </Button>
        <Button
          size='sm'
          variant='outline'
          disabled={!selected.size || busy}
          onClick={() => setEditor({ kind: 'quality' })}
        >
          设置降智
        </Button>
        <Button
          size='sm'
          variant='outline'
          className='text-destructive'
          disabled={!selected.size || busy}
          onClick={() => setDeleteMode('selected')}
        >
          <Trash2 aria-hidden='true' /> 删除选中
        </Button>
        <Button
          size='sm'
          variant='outline'
          className='text-destructive'
          disabled={!data || busy}
          onClick={() => setDeleteMode('degraded')}
        >
          删除降智账号
        </Button>
        {selected.size > 0 && (
          <Button
            size='sm'
            variant='ghost'
            disabled={busy}
            onClick={() => setSelected(new Set())}
          >
            清除选择
          </Button>
        )}
      </div>
      <QueryGate loading={list.isPending} error={data ? null : list.error}>
        {list.isError && data && (
          <p role='alert' className='mb-2 text-sm text-destructive'>
            刷新失败，{errorMessage(list.error)}
          </p>
        )}
        <div className='rounded-md border'>
          <Table density='compact' aria-label='账号卡密'>
            <TableHeader>
              <TableRow className='bg-muted/40'>
                <TableHead className='w-9'>
                  <Checkbox
                    aria-label='全选本页账号'
                    checked={
                      fullySelected ||
                      (partlySelected ? 'indeterminate' : false)
                    }
                    disabled={!hasItems || busy}
                    onCheckedChange={(value) =>
                      select(
                        items.map((item) => item.id),
                        value === true
                      )
                    }
                  />
                </TableHead>
                <TableHead>账号</TableHead>
                <TableHead>密码</TableHead>
                <TableHead>套餐</TableHead>
                <TableHead>降智状态</TableHead>
                <TableHead>2FA</TableHead>
                <TableHead>邮箱</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!hasItems && (
                <TableRow>
                  <TableCell
                    colSpan={7}
                    className='py-9 text-center text-muted-foreground'
                  >
                    {q ? '没有匹配的账号' : '暂无账号卡密'}
                  </TableCell>
                </TableRow>
              )}
              {items.map((item) => (
                <TableRow
                  key={item.id}
                  data-state={selected.has(item.id) ? 'selected' : undefined}
                >
                  <TableCell>
                    <Checkbox
                      aria-label={'选择 ' + item.account}
                      checked={selected.has(item.id)}
                      disabled={busy}
                      onCheckedChange={(value) =>
                        select([item.id], value === true)
                      }
                    />
                  </TableCell>
                  <TableCell
                    className='max-w-64 truncate font-medium'
                    title={item.account}
                  >
                    {item.account}
                  </TableCell>
                  <TableCell>
                    <Button
                      variant='ghost'
                      size='sm'
                      onClick={() => setPasswordCard(item)}
                    >
                      查看密码
                    </Button>
                  </TableCell>
                  <TableCell className='max-w-40 truncate' title={item.plan}>
                    {item.plan}
                  </TableCell>
                  <TableCell>
                    <select
                      aria-label={item.account + '的降智状态'}
                      className='h-8 rounded border bg-background px-2 text-sm'
                      value={item.quality}
                      disabled={busy}
                      onChange={(event) => {
                        const quality = event.target.value as Quality
                        void run(async () => {
                          await change([item.id], { quality })
                        })
                      }}
                    >
                      {Object.entries(qualityLabels).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </TableCell>
                  <TableCell>
                    <div className='flex items-center gap-2 tabular-nums'>
                      {seconds > 0 ? (
                        <Button
                          variant='ghost'
                          size='sm'
                          className='font-mono'
                          title='复制动态验证码'
                          onClick={() => void copy(item.code, '验证码')}
                        >
                          {item.code}
                        </Button>
                      ) : (
                        <span className='px-3 font-mono text-muted-foreground'>
                          ······
                        </span>
                      )}
                      <span className='w-9 text-xs text-muted-foreground'>
                        {seconds ? seconds + ' 秒' : '更新中'}
                      </span>
                      <Button
                        size='sm'
                        variant='ghost'
                        disabled={busy}
                        onClick={() => setTotpCard(item)}
                      >
                        替换 2FA
                      </Button>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className='flex max-w-sm flex-wrap items-center gap-x-2 gap-y-1'>
                      {item.mailboxes.map((mail) => (
                        <a
                          key={mail.id}
                          className='inline-flex max-w-64 items-center gap-1 text-primary underline-offset-2 hover:underline'
                          href={
                            apiBase() +
                            endpoint +
                            '/' +
                            item.id +
                            '/mailboxes/' +
                            mail.id
                          }
                          target='_blank'
                          rel='noopener noreferrer'
                          title={'查看 ' + mail.email}
                        >
                          <span className='truncate'>{mail.email}</span>
                          <ExternalLink
                            aria-hidden='true'
                            className='size-3 shrink-0'
                          />
                        </a>
                      ))}
                      <Button
                        size='sm'
                        variant='ghost'
                        disabled={busy}
                        onClick={() =>
                          setEditor({
                            kind: 'mailbox',
                            id: item.id,
                            account: item.account,
                          })
                        }
                      >
                        添加邮箱
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {data && (
          <div className='mt-3 flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground'>
            <span>
              {data.total > 0
                ? data.offset + 1 + '–' + (data.offset + items.length) + ' / '
                : ''}
              {data.total} 个账号
            </span>
            {data.total > data.page_size && (
              <div className='flex gap-2'>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={!data.offset || busy}
                  onClick={() => setOffset(data.offset - data.page_size)}
                >
                  上一页
                </Button>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={data.offset + data.page_size >= data.total || busy}
                  onClick={() => setOffset(data.offset + data.page_size)}
                >
                  下一页
                </Button>
              </div>
            )}
          </div>
        )}
      </QueryGate>
      {editor && (
        <CardEditor
          editor={editor}
          plans={data?.plans ?? []}
          selectedCount={selected.size}
          busy={busy}
          onClose={() => setEditor(null)}
          onSave={save}
        />
      )}
      {passwordCard && (
        <PasswordDialog
          endpoint={endpoint}
          item={passwordCard}
          onClose={() => setPasswordCard(null)}
        />
      )}
      {totpCard && (
        <ReplaceTotpDialog
          endpoint={endpoint}
          item={totpCard}
          onClose={() => setTotpCard(null)}
          onSaved={() => {
            setTotpCard(null)
            void client.invalidateQueries({ queryKey: listKey })
            toast.success('2FA 已替换')
          }}
        />
      )}
      <ConfirmDialog
        open={deleteMode !== null}
        onOpenChange={(open) => {
          if (!busy && !open) setDeleteMode(null)
        }}
        title={
          deleteMode === 'degraded' ? '删除全部降智账号' : '删除选中的卡密'
        }
        desc={
          deleteMode === 'degraded'
            ? '将删除所有标为降智的卡密及其邮箱，包括其他分页。'
            : '将删除 ' + selected.size + ' 个账号及其保存的邮箱。'
        }
        destructive
        isLoading={busy}
        disabled={deleteMode === 'selected' && !selected.size}
        cancelBtnText='取消'
        confirmText='确认删除'
        handleConfirm={remove}
      />
    </PageHeader>
  )
}
