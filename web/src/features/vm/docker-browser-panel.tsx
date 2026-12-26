import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import RFB from '@novnc/novnc'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { bindBrowserClipboard } from './browser-clipboard'
import { CodexCredentialPanel } from './codex-credential-panel'
import { vmQueryOptions } from './queries'

type State = {
  environment?: { timezone?: string; locale?: string; region?: string }
  ready?: boolean
  browser_open?: boolean
  display_running?: boolean
  resident_supervisor?: boolean
  official_login?: { status: string }
}

let viewerId: string | undefined

function displayViewerId() {
  viewerId ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
  return viewerId
}

function BrowserViewer({
  id,
  onClose,
  onReconnect,
  reconnecting,
  controls,
}: {
  id: string
  onClose: () => void
  onReconnect: () => void
  reconnecting: boolean
  controls: React.ReactNode
}) {
  const target = useRef<HTMLDivElement>(null)
  const client = useRef<RFB | null>(null)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState('')
  const [clipboard, setClipboard] = useState('')
  const [clipboardStatus, setClipboardStatus] = useState(
    'Click inside the viewer to sync the local clipboard.'
  )
  useEffect(() => {
    const abort = new AbortController()
    let gone = false
    let failed = false
    let rfb: RFB | undefined
    let unbindClipboard: (() => void) | undefined
    const deadline = window.setTimeout(() => {
      fail('预览连接超时，请重新连接')
    }, 25_000)

    function fail(message: string, disconnect = true) {
      if (gone || failed) return
      failed = true
      window.clearTimeout(deadline)
      abort.abort()
      unbindClipboard?.()
      client.current = null
      if (disconnect) rfb?.disconnect()
      setConnected(false)
      setError(message)
    }

    void api<{ ticket: string }>(
      '/api/panel/vms/' + encodeURIComponent(id) + '/browser/ticket',
      {
        method: 'POST',
        body: JSON.stringify({ viewer: displayViewerId() }),
        signal: abort.signal,
      }
    )
      .then(({ ticket }) => {
        const surface = target.current
        if (gone || failed || !surface) return
        const url = new URL(
          '/api/panel/vms/' + encodeURIComponent(id) + '/browser/display',
          window.location.href
        )
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        url.searchParams.set('ticket', ticket)
        const connection = new RFB(surface, url.toString())
        rfb = connection
        connection.scaleViewport = true
        connection.resizeSession = false
        client.current = connection
        connection.addEventListener('connect', () => {
          if (gone || failed) return
          window.clearTimeout(deadline)
          setConnected(true)
          unbindClipboard = bindBrowserClipboard({
            rfb: connection,
            target: surface,
            clipboard: navigator.clipboard,
            isActive: () =>
              !gone && !failed && document.hasFocus() && !document.hidden,
            onText: setClipboard,
            onStatus: setClipboardStatus,
          })
        })
        connection.addEventListener('disconnect', () =>
          fail('预览已断开，可以重新连接', false)
        )
        connection.addEventListener('securityfailure', () =>
          fail('预览握手失败，请重新连接')
        )
      })
      .catch((error: Error) => fail(error.message))

    return () => {
      gone = true
      window.clearTimeout(deadline)
      abort.abort()
      unbindClipboard?.()
      if (!failed) rfb?.disconnect()
      client.current = null
    }
  }, [id])
  return (
    <div
      role='dialog'
      aria-modal='true'
      aria-label='Docker browser'
      className='fixed inset-0 z-50 flex flex-col bg-background p-3'
    >
      <div className='mb-2 flex flex-wrap items-center gap-2'>
        <strong className='text-sm'>Docker browser</strong>
        <span role='status' className='text-xs text-muted-foreground'>
          {connected ? '已连接' : error || '正在连接预览…'}
        </span>
        {controls}
        <Button
          size='sm'
          variant='outline'
          disabled={reconnecting}
          onClick={onReconnect}
        >
          重新连接
        </Button>
        <Button
          className='ms-auto'
          size='sm'
          variant='outline'
          onClick={onClose}
        >
          Close viewer
        </Button>
      </div>
      <div ref={target} className='min-h-0 flex-1 overflow-hidden bg-black' />
      <div className='mt-2 flex gap-2'>
        <textarea
          className='min-h-16 flex-1 rounded-md border bg-background px-3 py-2 text-sm'
          aria-label='Shared clipboard'
          placeholder='Paste local text here, or copy text inside the remote browser.'
          maxLength={262144}
          value={clipboard}
          onChange={(e) => setClipboard(e.target.value)}
        />
        <Button
          variant='outline'
          disabled={!connected}
          onClick={() => {
            client.current?.clipboardPasteFrom(clipboard)
            setClipboardStatus(
              'Sent to remote clipboard. Paste inside the remote browser.'
            )
          }}
        >
          Send to remote
        </Button>
        <Button
          variant='outline'
          disabled={!clipboard}
          onClick={() => {
            if (!navigator.clipboard) {
              setClipboardStatus('Select the text above and copy it manually.')
              return
            }
            void navigator.clipboard
              .writeText(clipboard)
              .then(() => setClipboardStatus('Copied to local clipboard.'))
              .catch(() =>
                setClipboardStatus(
                  'Select the text above and copy it manually.'
                )
              )
          }}
        >
          Copy to local
        </Button>
      </div>
      <p role='status' className='mt-1 text-xs text-muted-foreground'>
        {clipboardStatus}
      </p>
    </div>
  )
}

export function DockerBrowserPanel({
  vm,
  onCompleted,
}: {
  vm: Vm
  onCompleted?: () => void
}) {
  const [viewer, setViewer] = useState(false)
  const [viewerAttempt, setViewerAttempt] = useState(0)
  const [showImport, setShowImport] = useState(false)
  const qc = useQueryClient()
  const done = useRef(false)
  const viewerWanted = useRef(false)
  const endpoint = '/api/panel/vms/' + encodeURIComponent(vm.id) + '/browser/'
  const state = useQuery({
    queryKey: ['docker-browser', vm.id, endpoint],
    queryFn: () => api<State>(endpoint + 'status'),
    refetchInterval: 2000,
  })
  const action = useMutation({
    mutationFn: (name: string) =>
      api<State>(
        name === 'stop'
          ? '/api/panel/vms/' + encodeURIComponent(vm.id) + '/stop'
          : endpoint + name,
        { method: 'POST' }
      ),
    onSuccess: (result, name) => {
      if ((name === 'login' || name === 'open') && viewerWanted.current) {
        setViewer(true)
        setViewerAttempt((attempt) => attempt + 1)
      } else if (name === 'close' || name === 'stop') {
        viewerWanted.current = false
        setViewer(false)
        setShowImport(false)
      }
      if (name !== 'stop')
        qc.setQueryData(['docker-browser', vm.id, endpoint], result)
      // The preview is ready as soon as the display endpoint responds.
      if (name !== 'open')
        void Promise.all([
          qc.invalidateQueries({ queryKey: ['docker-browser', vm.id] }),
          qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
          qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey }),
        ])
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const loginStatus = state.data?.official_login?.status
  const pending = loginStatus === 'pending'
  useEffect(() => {
    if (loginStatus === 'completed' && !done.current) {
      done.current = true
      void qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey })
      void qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey })
      onCompleted?.()
    } else if (loginStatus === 'pending') done.current = false
  }, [loginStatus, onCompleted, qc, vm.id])
  const loginControls = (
    <>
      <Button
        size='sm'
        disabled={action.isPending || pending}
        onClick={() => {
          viewerWanted.current = true
          action.mutate('login')
        }}
      >
        {pending ? '等待官方登录…' : '登录 Codex'}
      </Button>
      {pending && (
        <Button
          size='sm'
          variant='outline'
          disabled={action.isPending}
          onClick={() => action.mutate('login-cancel')}
        >
          取消登录
        </Button>
      )}
    </>
  )
  return (
    <div className='space-y-3'>
      <div className='flex flex-wrap items-center gap-2'>
        {loginControls}
        <Button
          size='sm'
          variant='outline'
          disabled={action.isPending}
          onClick={() => {
            viewerWanted.current = true
            if (
              state.data?.browser_open &&
              state.data.display_running !== false
            )
              setViewer(true)
            else action.mutate('open')
          }}
        >
          打开 Docker 窗口
        </Button>
        {state.data?.browser_open && (
          <Button
            size='sm'
            variant='ghost'
            disabled={action.isPending || pending}
            onClick={() => action.mutate('close')}
          >
            关闭浏览器
          </Button>
        )}
        {state.data?.ready && (
          <Button
            size='sm'
            variant='outline'
            disabled={action.isPending || pending}
            onClick={() => action.mutate('stop')}
          >
            停止 Docker 环境
          </Button>
        )}
      </div>
      <p role='status' className='text-xs text-muted-foreground'>
        {loginStatus === 'completed'
          ? '已保存新凭据'
          : loginStatus === 'failed'
            ? '官方登录未完成，请重试'
            : loginStatus === 'cancelled'
              ? '已取消登录'
              : state.data?.ready
                ? 'Docker 在线'
                : 'Docker 待启动'}
        {state.data?.environment?.timezone &&
          ' · ' + state.data.environment.timezone}
      </p>
      {state.error && (
        <p role='alert' className='text-xs text-destructive'>
          {state.error.message}
        </p>
      )}
      {viewer && (
        <BrowserViewer
          key={viewerAttempt}
          id={vm.id}
          onClose={() => {
            viewerWanted.current = false
            setViewer(false)
            setShowImport(false)
          }}
          onReconnect={() => {
            if (state.data?.display_running === false) action.mutate('open')
            else setViewerAttempt((attempt) => attempt + 1)
          }}
          reconnecting={action.isPending}
          controls={
            <>
              {loginControls}
              <Button
                size='sm'
                variant='outline'
                onClick={() => setShowImport(!showImport)}
              >
                {showImport ? '收起导入' : '导入 JSON'}
              </Button>
            </>
          }
        />
      )}
      {viewer && showImport && (
        <aside className='fixed top-16 right-3 z-[51] max-h-[80dvh] w-[min(32rem,calc(100vw-1.5rem))] overflow-auto rounded-lg border bg-background p-4 shadow-xl'>
          <CodexCredentialPanel
            vm={vm}
            loginActive={pending}
            onCommitted={() => setShowImport(false)}
          />
        </aside>
      )}
    </div>
  )
}
