import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { copyText } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { QueryGate } from '@/components/query-gate'
import { qualityLabels, type Quality } from './quality'

export type Editor =
  | { kind: 'import' | 'plan' | 'quality' }
  | { kind: 'mailbox'; id: number; account: string }

export type CardEdit =
  | { kind: 'import'; plan: string; text: string }
  | { kind: 'plan'; plan: string }
  | { kind: 'quality'; quality: Quality }
  | { kind: 'mailbox'; id: number; text: string }

const titles = {
  import: '批量导入卡密',
  plan: '批量修改套餐',
  quality: '批量设置降智状态',
  mailbox: '添加邮箱',
}
const standardPlans = ['Free', 'Plus', 'Pro', 'Business', 'Enterprise', 'Edu']

export function CardEditor({
  editor,
  plans,
  selectedCount,
  busy,
  onClose,
  onSave,
}: {
  editor: Editor
  plans: string[]
  selectedCount: number
  busy: boolean
  onClose: () => void
  onSave: (edit: CardEdit) => void
}) {
  const [plan, setPlan] = useState('')
  const [text, setText] = useState('')
  const [quality, setQuality] = useState<Quality | ''>('')
  const needsPlan = editor.kind === 'import' || editor.kind === 'plan'
  const needsText = editor.kind === 'import' || editor.kind === 'mailbox'
  const disabled =
    busy ||
    (needsPlan && !plan.trim()) ||
    (needsText && !text.trim()) ||
    (editor.kind === 'quality' && !quality)
  const description =
    editor.kind === 'import'
      ? '每行一条账号----密码----2FA。可使用任意数量的连字符分隔，重复账号和无关行会自动跳过。'
      : editor.kind === 'mailbox'
        ? editor.account
        : '将应用到选中的 ' + selectedCount + ' 个账号。'

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent fullScreen={editor.kind === 'import'}>
        <DialogHeader>
          <DialogTitle>{titles[editor.kind]}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className='space-y-4'
          onSubmit={(event) => {
            event.preventDefault()
            if (disabled) return
            if (editor.kind === 'import') onSave({ kind: 'import', plan, text })
            else if (editor.kind === 'plan') onSave({ kind: 'plan', plan })
            else if (editor.kind === 'mailbox')
              onSave({ kind: 'mailbox', id: editor.id, text })
            else if (quality) onSave({ kind: 'quality', quality })
          }}
        >
          {needsPlan && (
            <div className='space-y-2'>
              <Label htmlFor='card-plan'>套餐</Label>
              <Input
                id='card-plan'
                value={plan}
                onChange={(event) => setPlan(event.target.value)}
                list='card-plans'
                maxLength={80}
                placeholder='选择或填写套餐'
                autoComplete='off'
                required
                disabled={busy}
              />
              <datalist id='card-plans'>
                {[...new Set([...standardPlans, ...plans])].map((name) => (
                  <option value={name} key={name} />
                ))}
              </datalist>
            </div>
          )}
          {editor.kind === 'import' && (
            <>
              <div className='space-y-2'>
                <Label htmlFor='card-import-text'>卡密文本</Label>
                <Textarea
                  id='card-import-text'
                  className='min-h-[45dvh] resize-y font-mono'
                  placeholder='账号----密码----Base32 2FA 密钥'
                  autoComplete='off'
                  spellCheck={false}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  required
                  disabled={busy}
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='card-import-file'>或读取文本文件</Label>
                <Input
                  id='card-import-file'
                  type='file'
                  accept='.txt,text/plain'
                  disabled={busy}
                  onChange={(event) => {
                    const file = event.target.files?.[0]
                    if (!file) return
                    if (file.size > 2 * 1024 * 1024) {
                      toast.error('文件过大，请拆分批次')
                      return
                    }
                    void file
                      .text()
                      .then(setText)
                      .catch(() => toast.error('无法读取文本文件'))
                  }}
                />
              </div>
            </>
          )}
          {editor.kind === 'quality' && (
            <div className='space-y-2'>
              <Label htmlFor='card-quality'>降智状态</Label>
              <select
                id='card-quality'
                className='h-9 w-full rounded-md border bg-background px-3 text-sm'
                value={quality}
                onChange={(event) =>
                  setQuality(event.target.value as Quality | '')
                }
                required
                disabled={busy}
              >
                <option value='' disabled>
                  选择状态
                </option>
                {Object.entries(qualityLabels).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          )}
          {editor.kind === 'mailbox' && (
            <div className='space-y-2'>
              <Label htmlFor='card-mailbox'>邮箱和查看链接</Label>
              <Input
                id='card-mailbox'
                placeholder='邮箱----https://…'
                value={text}
                maxLength={4096}
                onChange={(event) => setText(event.target.value)}
                autoComplete='off'
                spellCheck={false}
                required
                disabled={busy}
              />
            </div>
          )}
          <DialogFooter>
            <Button
              type='button'
              variant='outline'
              onClick={onClose}
              disabled={busy}
            >
              取消
            </Button>
            <Button type='submit' disabled={disabled}>
              {editor.kind === 'import' ? '导入' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function PasswordDialog({
  endpoint,
  item,
  onClose,
}: {
  endpoint: string
  item: { id: number; account: string }
  onClose: () => void
}) {
  const secret = useQuery({
    queryKey: ['panel', 'account-cards', 'password', endpoint, item.id],
    queryFn: ({ signal }) =>
      api<{ password: string }>(endpoint + '/' + item.id + '/password', {
        signal,
      }),
    gcTime: 0,
    retry: false,
  })
  const password = secret.data?.password
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>账号密码</DialogTitle>
          <DialogDescription>{item.account}</DialogDescription>
        </DialogHeader>
        <QueryGate loading={secret.isPending} error={secret.error}>
          {password && (
            <Input
              aria-label='账号密码'
              className='font-mono'
              value={password}
              readOnly
            />
          )}
        </QueryGate>
        <DialogFooter>
          <Button variant='outline' onClick={onClose}>
            关闭
          </Button>
          <Button
            disabled={!password}
            onClick={async () => {
              if (password && (await copyText(password)))
                toast.success('密码已复制')
              else toast.error('复制失败，请手动选择文本')
            }}
          >
            复制密码
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
