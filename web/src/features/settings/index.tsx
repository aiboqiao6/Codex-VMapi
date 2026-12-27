import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from '@tanstack/react-router'
import { VIEW_TITLES } from '@/config/nav'
import type { NotifyConfig } from '@/types/panel-routing'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { BackupPane } from '@/features/settings/backup-pane'
import { LogsPane } from '@/features/settings/logs-pane'
import { settingsTabId } from '@/features/settings/navigation'
import { NotifyPane } from '@/features/settings/notify-pane'
import { OpenaiPane } from '@/features/settings/openai-pane'
import {
  notifyQueryOptions,
  routingQueryOptions,
} from '@/features/settings/queries'
import { SaveBar } from '@/features/settings/save-bar'
import { SettingsNav } from '@/features/settings/settings-nav'
import { SettingsSkeleton } from '@/features/settings/settings-skeleton'
import { Socks5Pane } from '@/features/settings/socks5-pane'
import { StickyPane } from '@/features/settings/sticky-pane'
import { AccountsPane } from './accounts-pane'
import { QuotaProtectionPane } from './quota-protection-pane'
import { recordOf } from './quota-values'
import { RequestsPane } from './requests-pane'
import { settingsPatch, settingsValidation } from './settings-patch'
import { SystemPromptPane } from './system-prompt-pane'

export function SettingsPage() {
  const { tab: raw } = useParams({ from: '/_authenticated/settings/$tab' })
  const tab = settingsTabId(raw)
  const routing = useQuery(routingQueryOptions())
  const ready = routing.data?.settings_revision === 1
  const qc = useQueryClient()
  const [draft, setDraft] = useState<Record<string, unknown>>({})
  const [discardKey, setDiscardKey] = useState(0)
  const hydrated = useRef(false)
  const serverSnapshot = useRef<Record<string, unknown> | null>(null)
  const acceptNextServer = useRef(false)
  useEffect(() => {
    if (!routing.data) return
    const next = routing.data
    const shouldAccept = acceptNextServer.current
    acceptNextServer.current = false
    const previousSnapshot = serverSnapshot.current
    const wasHydrated = hydrated.current
    setDraft((current) => {
      const clean =
        previousSnapshot === null ||
        JSON.stringify(current) === JSON.stringify(previousSnapshot)
      if (!wasHydrated || clean || shouldAccept) return next
      return current
    })
    serverSnapshot.current = next
    hydrated.current = true
  }, [routing.data])

  const save = useMutation({
    mutationFn: () => {
      if (!ready) throw new Error('后端尚未加载此次设置更新，暂不能保存')
      const invalid = settingsValidation(draft)
      if (invalid) throw new Error(invalid)
      return api('/api/panel/routing', {
        method: 'PUT',
        body: JSON.stringify(settingsPatch(draft, routing.data || {})),
      })
    },
    onSuccess: async () => {
      toast.success(
        tab === 'quota-protection'
          ? '额度保护设置已保存'
          : '已保存；系统提示词按页面说明在新会话中生效'
      )
      acceptNextServer.current = true
      await Promise.all([
        qc.invalidateQueries({ queryKey: routingQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: ['panel', 'vms'] }),
        ...(tab === 'notify'
          ? [qc.invalidateQueries({ queryKey: notifyQueryOptions().queryKey })]
          : []),
      ])
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const sticky = (draft.sticky as Record<string, unknown> | undefined) || {}
  const logging = (draft.logging as Record<string, unknown> | undefined) || {}
  const serverJson = routing.data ? JSON.stringify(routing.data) : null
  const blockedReason = settingsValidation(draft)
  const dirty =
    serverJson !== null &&
    Object.keys(draft).length > 0 &&
    Object.keys(settingsPatch(draft, routing.data || {})).length > 0
  const hideSave = tab === 'socks5' || tab === 'backup'
  const showSaveBar = dirty && !hideSave

  const discard = () => {
    const next = routing.data ?? {}
    setDraft(next)
    serverSnapshot.current = next
    hydrated.current = true
    setDiscardKey((k) => k + 1)
  }

  // Ctrl/Cmd+S = 保存。设置页里浏览器的「保存网页」永远不是本意，直接拦。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key !== 's') return
      e.preventDefault()
      if (!ready || !dirty || hideSave || save.isPending || blockedReason)
        return
      save.mutate()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <PageHeader
      title={VIEW_TITLES.settings}
      description={
        tab === 'openai' ? 'OAuth 推理入口、客户端准入与账号配额。' : undefined
      }
    >
      <div className='@2xl/content:grid @2xl/content:grid-cols-[10.5rem_1fr] @2xl/content:gap-8'>
        <SettingsNav active={tab} />
        <div
          className={cn(
            'mt-4 min-w-0 @2xl/content:mt-0',
            showSaveBar && 'pb-16'
          )}
        >
          <QueryGate
            loading={routing.isLoading}
            error={routing.error}
            skeleton={<SettingsSkeleton />}
          >
            {routing.data && !ready ? (
              <p
                role='status'
                className='mb-4 rounded-md border p-3 text-sm text-muted-foreground'
              >
                后端尚未加载此次更新，设置暂为只读。文件更新不会中断会话；后端加载更新后即可保存。
              </p>
            ) : null}
            <fieldset
              disabled={!ready || save.isPending}
              key={`${tab}:${discardKey}`}
              className='animate-settings-pane-in space-y-3'
            >
              {tab === 'sticky' ? (
                <StickyPane
                  value={sticky}
                  saving={save.isPending}
                  pending={dirty}
                  onChange={(patch) =>
                    setDraft((current) => ({
                      ...current,
                      sticky: {
                        ...((current.sticky as Record<string, unknown>) || {}),
                        ...patch,
                      },
                    }))
                  }
                />
              ) : null}
              {tab === 'accounts' ? (
                <AccountsPane
                  console={(draft.console as Record<string, unknown>) || {}}
                  testing={
                    ((draft.codex as Record<string, unknown>)
                      ?.account_testing as Record<string, unknown>) || {}
                  }
                  disabled={save.isPending}
                  onConsole={(value) =>
                    setDraft((current) => ({ ...current, console: value }))
                  }
                  onTesting={(value) =>
                    setDraft((current) => ({
                      ...current,
                      codex: {
                        ...((current.codex as Record<string, unknown>) || {}),
                        account_testing: value,
                      },
                    }))
                  }
                />
              ) : null}
              {tab === 'quota-protection' ? (
                <QuotaProtectionPane
                  quota={recordOf(recordOf(draft.codex).quota)}
                  disabled={save.isPending || !ready}
                  onChange={(patch) =>
                    setDraft((current) => {
                      const codex = recordOf(current.codex)
                      return {
                        ...current,
                        codex: {
                          ...codex,
                          quota: { ...recordOf(codex.quota), ...patch },
                        },
                      }
                    })
                  }
                />
              ) : null}
              {tab === 'openai' ? (
                <OpenaiPane
                  websocket={
                    (draft.websocket as Record<string, unknown> | undefined) ||
                    {}
                  }
                  codex={
                    (draft.codex as Record<string, unknown> | undefined) || {}
                  }
                  onWebsocketChange={(next) =>
                    setDraft((current) => ({ ...current, websocket: next }))
                  }
                  onCodexChange={(next) =>
                    setDraft((current) => ({ ...current, codex: next }))
                  }
                  saving={save.isPending}
                  pending={dirty}
                />
              ) : null}
              {tab === 'requests' ? (
                <RequestsPane
                  failover={(draft.failover as Record<string, unknown>) || {}}
                  pool={(draft.pool as Record<string, unknown>) || {}}
                  disabled={save.isPending}
                  onFailover={(value) =>
                    setDraft((current) => ({ ...current, failover: value }))
                  }
                  onPool={(value) =>
                    setDraft((current) => ({ ...current, pool: value }))
                  }
                />
              ) : null}
              {tab === 'system-prompt' ? (
                <SystemPromptPane
                  value={(draft.system_prompt as Record<string, unknown>) || {}}
                  disabled={save.isPending}
                  onChange={(value) =>
                    setDraft((current) => ({
                      ...current,
                      system_prompt: value,
                    }))
                  }
                />
              ) : null}
              {tab === 'logs' ? (
                <LogsPane
                  value={logging}
                  onChange={(next) => setDraft({ ...draft, logging: next })}
                />
              ) : null}

              {tab === 'notify' ? (
                <NotifyPane
                  value={draft.notify as NotifyConfig | undefined}
                  onChange={(next) => setDraft({ ...draft, notify: next })}
                />
              ) : null}
              {tab === 'socks5' ? <Socks5Pane /> : null}
              {tab === 'backup' ? <BackupPane /> : null}
            </fieldset>
          </QueryGate>
        </div>
      </div>
      {showSaveBar ? (
        <SaveBar
          blockedReason={blockedReason}
          saving={save.isPending}
          onSave={() => save.mutate()}
          onDiscard={discard}
        />
      ) : null}
    </PageHeader>
  )
}
