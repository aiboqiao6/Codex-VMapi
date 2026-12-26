import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { Download, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { dashboardQueryOptions } from '@/features/overview/queries'
import type { CommitResult } from '@/features/vm/credential-panel'
import { vmQueryOptions } from '@/features/vm/queries'

function Hint({ children }: { children: React.ReactNode }) {
  return <p className='text-xs text-muted-foreground'>{children}</p>
}

function fileSizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  return `${Math.max(0.1, bytes / 1024).toFixed(1)} KB`
}

export function CodexCredentialPanel({
  vm,
  onCommitted,
  loginActive = false,
}: {
  vm: Vm
  onCommitted?: (data: CommitResult, vmId: string, what: string) => void
  loginActive?: boolean
}) {
  const qc = useQueryClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [fileError, setFileError] = useState('')
  const [pickedFile, setPickedFile] = useState<{
    name: string
    size: number
  } | null>(null)

  useEffect(() => {
    setText('')
    setFileError('')
    setPickedFile(null)
  }, [vm.id])

  const invalidate = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
      qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey }),
    ])

  const importCred = useMutation({
    mutationFn: () =>
      api<CommitResult>('/api/panel/vms/import', {
        method: 'POST',
        body: JSON.stringify({
          vm_id: vm.id,
          type: 'codex',
          mode: 'json',
          auth_json: text,
        }),
      }),
    onSuccess: async (data) => {
      setText('')
      setFileError('')
      setPickedFile(null)
      await invalidate()
      toast.success('已导入 GPT OAuth')
      onCommitted?.(data, vm.id, '已导入 GPT OAuth')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const busy = importCred.isPending || loginActive
  const exportCpa = useMutation({
    mutationFn: () => api<Record<string, unknown>>('/api/panel/vms/' + encodeURIComponent(vm.id) + '/export/cpa', {method:'POST'}),
    onSuccess: (document) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(document, null, 2)], {type:'application/json'}))
      const link = window.document.createElement('a')
      link.href = url; link.download = 'codex-' + vm.id + '.json'
      window.document.body.appendChild(link); link.click(); link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast.success('CPA JSON 已导出')
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const placeholder = '粘贴官方 auth.json 或 CPA / CLIProxyAPI Codex JSON'

  async function onPickFile(file: File | undefined) {
    setFileError('')
    if (!file) return
    if (file.size > 65536) {setFileError('账号 JSON 文件不能超过 64 KiB'); return}
    try {
      const raw = await file.text()
      setText(raw)
      setPickedFile({ name: file.name, size: file.size })
    } catch {
      setPickedFile(null)
      setFileError('文件读取失败')
    }
  }

  return (
    <div className='space-y-3'>
      <div className='space-y-2'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <Label htmlFor='codex-import-text'>账号 JSON · auth.json / CPA</Label>

          <>
            <input
              ref={fileRef}
              type='file'
              accept='application/json,.json'
              className='hidden'
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                void onPickFile(file)
              }}
            />
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={busy}
              onClick={() => fileRef.current?.click()}
            >
              <Upload className='size-3.5' aria-hidden='true' />
              上传文件
            </Button>
            <Button type='button' size='sm' variant='outline' disabled={!vm.has_token || exportCpa.isPending} loading={exportCpa.isPending} onClick={() => exportCpa.mutate()}>
              <Download className='size-3.5' aria-hidden='true' />导出 CPA JSON
            </Button>
          </>
        </div>
        {pickedFile ? (
          <div className='flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2'>
            <div className='min-w-0'>
              <p className='truncate text-sm'>{pickedFile.name}</p>
              <p className='text-xs text-muted-foreground'>
                {fileSizeLabel(pickedFile.size)} · 已读取，不展示原文
              </p>
            </div>
            <Button
              type='button'
              size='sm'
              variant='ghost'
              disabled={busy}
              onClick={() => {
                setPickedFile(null)
                setText('')
                setFileError('')
              }}
            >
              清除
            </Button>
          </div>
        ) : (
          <Textarea
            id='codex-import-text'
            rows={8}
            value={text}
            disabled={busy}
            onChange={(event) => {
              setFileError('')
              setText(event.target.value)
            }}
            placeholder={placeholder}
          />
        )}
        {fileError ? (
          <p className='text-xs text-destructive'>{fileError}</p>
        ) : null}
        <Hint>
          支持官方 auth.json 和 CPA Codex JSON，需包含 access_token、refresh_token 和 id_token。
        </Hint>
        <Button
          size='sm'
          disabled={!text.trim() || busy || (vm.status === 'running' && vm.browser_environment?.schema !== 1)}
          loading={importCred.isPending}
          onClick={() => importCred.mutate()}
        >
          {importCred.isPending ? '写入中…' : '导入 GPT OAuth'}
        </Button>
      </div>
    </div>
  )
}
