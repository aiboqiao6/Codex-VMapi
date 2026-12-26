import { useRef, useState } from 'react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { errorMessage } from '@/components/query-gate'

async function readQr(file: File) {
  if (
    !/^image\/(?:png|jpeg|webp|gif|bmp)$/.test(file.type) ||
    file.size > 10 * 1024 * 1024
  )
    throw new Error('请粘贴 10 MB 以内的二维码图片')
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('无法读取剪贴板图片')
  })
  try {
    const { default: scan } = await import('jsqr')
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('浏览器无法读取图片')
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const image = context.getImageData(0, 0, canvas.width, canvas.height)
    const code = scan(image.data, image.width, image.height)?.data
    if (!code) throw new Error('未识别到二维码，请粘贴清晰的二维码截图')
    return code
  } finally {
    bitmap.close()
  }
}

export function ReplaceTotpDialog({
  endpoint,
  item,
  onClose,
  onSaved,
}: {
  endpoint: string
  item: { id: number; account: string }
  onClose: () => void
  onSaved: () => void
}) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const saving = useRef(false)

  async function save(input: string | File) {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setError('')
    try {
      const value = typeof input === 'string' ? input : await readQr(input)
      await api(endpoint + '/' + item.id + '/totp', {
        method: 'PUT',
        body: JSON.stringify({ value }),
      })
      onSaved()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>替换 2FA</DialogTitle>
          <DialogDescription>
            {item.account} · 粘贴二维码图片后自动识别并替换。
          </DialogDescription>
        </DialogHeader>
        <form
          className='space-y-4'
          onSubmit={(event) => {
            event.preventDefault()
            if (value.trim()) void save(value)
          }}
        >
          <div className='space-y-2'>
            <Label htmlFor='replacement-totp'>二维码或新密钥</Label>
            <Textarea
              id='replacement-totp'
              value={value}
              disabled={busy}
              autoComplete='off'
              spellCheck={false}
              maxLength={4096}
              placeholder='粘贴二维码图片、otpauth 链接或 Base32 密钥'
              onChange={(event) => setValue(event.target.value)}
              onPaste={(event) => {
                const image = Array.from(event.clipboardData.files).find(
                  (file) => file.type.startsWith('image/')
                )
                if (!image) return
                event.preventDefault()
                void save(image)
              }}
            />
            {error && (
              <p role='alert' className='text-sm text-destructive'>
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type='button'
              variant='outline'
              disabled={busy}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type='submit' disabled={busy || !value.trim()}>
              {busy ? '正在替换…' : '保存新密钥'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
