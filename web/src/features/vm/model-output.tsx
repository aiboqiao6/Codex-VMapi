import { useState } from 'react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

function htmlOf(text: string): string | null {
  const fenced = text.match(/```(?:html|svg)\s*\n([\s\S]*?)```/i)
  if (fenced) return fenced[1].trim()
  const start = text.search(
    /<!doctype\s+html|<html[\s>]|<svg[\s>]|<(?:div|body|style|canvas)[\s>]/i
  )
  return start < 0
    ? null
    : text
        .slice(start)
        .replace(/\s*```\s*$/, '')
        .trim()
}

/** Model HTML runs in an opaque-origin sandbox with blocked resource requests. */
export function ModelOutput({
  text,
  compact = false,
}: {
  text: string
  compact?: boolean
}) {
  const [source, setSource] = useState(false)
  const html = htmlOf(text)
  const policy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"
  const doc = html
    ? `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:white;color:#111}${compact ? 'svg,canvas{max-width:100%;max-height:100vh}' : ''}</style></head><body>${html}</body></html>`
    : ''

  return (
    <div className='min-w-0 space-y-2'>
      {html ? (
        <div className='flex flex-wrap gap-2'>
          <Button
            size='sm'
            variant={source ? 'outline' : 'secondary'}
            aria-pressed={!source}
            onClick={() => setSource(false)}
          >
            HTML 预览
          </Button>
          <Button
            size='sm'
            variant={source ? 'secondary' : 'outline'}
            aria-pressed={source}
            onClick={() => setSource(true)}
          >
            原文
          </Button>
          <Button
            size='sm'
            variant='ghost'
            onClick={() => {
              const url = URL.createObjectURL(
                new Blob([html], { type: 'text/html;charset=utf-8' })
              )
              const link = document.createElement('a')
              link.href = url
              link.download = 'model-output.html'
              link.click()
              setTimeout(() => URL.revokeObjectURL(url), 1000)
            }}
          >
            下载 HTML
          </Button>
        </div>
      ) : null}
      {html && !source ? (
        <iframe
          title='模型输出 HTML 预览'
          sandbox='allow-scripts'
          referrerPolicy='no-referrer'
          srcDoc={doc}
          loading={compact ? 'lazy' : undefined}
          className={cn(
            'w-full rounded-md border bg-white',
            compact ? 'h-56' : 'h-[480px]'
          )}
        />
      ) : (
        <pre
          className={cn(
            'overflow-auto rounded-md border border-border/60 bg-muted/30 p-3 font-mono text-xs break-words whitespace-pre-wrap',
            compact ? 'h-56' : 'max-h-[600px]'
          )}
        >
          {text}
        </pre>
      )}
    </div>
  )
}
