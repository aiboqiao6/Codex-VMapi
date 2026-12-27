import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect, vi } from 'vitest'
import { accountCooldownTone, accountStatus, fleetGroup, poolStatus, residentProtectionUntil } from '@/lib/vm-status'
import { Tabs } from '@/components/ui/tabs'
import { poolQuota } from '@/lib/pool-quota'
import { TooltipProvider } from '@/components/ui/tooltip'
import { StatusMark } from '@/components/status-mark'
import { AccountRequestReadout } from './account-request-readout'
import { AccountCardSurface, AccountTableRow } from './account-surfaces'
import { BatchResultTile } from './batch-account-test'
import { CredentialPanel } from './credential-panel'
import { VmAccountTab } from './detail-account-tab'
import { FleetPulse } from './fleet-pulse'
import { vmWindows, zoneOf } from './vm-rack-model'
import type { Vm } from '@/types/panel-vm'

vi.mock('./docker-browser-panel', () => ({
  DockerBrowserPanel: () => <div>Docker login fixture</div>,
}))
vi.mock('./codex-credential-panel', () => ({
  CodexCredentialPanel: () => <div>Credential import fixture</div>,
}))
describe('shared account surfaces', () => {
  it('removes the retired BPS channel from account login', () => {
    const client = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CredentialPanel
          vm={{ id: 'vm-fixture', platform: 'openai', family: 'codex' }}
        />
      </QueryClientProvider>
    )
    expect(html).not.toContain('BPS')
    expect(html).toContain('Credential import fixture')
    client.clear()
  })
  it('keeps hardware and test protection in their own tabs instead of duplicating them in the account tab', () => {
    const client = new QueryClient()
    client.setQueryData(['panel', 'me'], { user: 'fixture', role: 'admin' })
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <Tabs defaultValue='account'>
            <VmAccountTab
              id='vm-fixture'
              vm={{
                id: 'vm-fixture',
                platform: 'openai',
                family: 'codex',
                has_token: true,
              }}
              acc={{}}
              dash={{ data: undefined }}
              credType='oauth'
              u5={0}
              u7={0}
              tierKey='codex'
              todayReadCache={0}
              todayWriteCache={0}
              todayHit={null}
              today={{ requests: 0, input: 0, output: 0 }}
              canRefresh={true}
              refreshBlocked=''
              busy={() => false}
              onNeedProxy={() => {}}
              onAction={() => {}}
              onCredentialCommitted={() => {}}
            />
          </Tabs>
        </TooltipProvider>
      </QueryClientProvider>
    )
    expect(html).not.toContain('Docker 硬件与设备信息')
    expect(html).not.toContain('过载后鹈鹕复查')
    expect(html).toContain('账号信息')
    client.clear()
  })
  it('restores the original fleet spending and seven-day success summary', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <FleetPulse
          filter='all'
          onFilter={() => {}}
          vms={[
            {
              id: 'vm-fixture',
              today_cost: 1.25,
              today_requests: 6,
              today_tokens: 1200,
              window_7d_cost: 8.5,
              window_7d_requests: 10,
              window_7d_success: 9,
              window_7d_errors: 1,
            },
          ]}
        />
      </TooltipProvider>
    )
    expect(html).toContain('今日消耗')
    expect(html).toContain('$1.25')
    expect(html).toContain('$8.50')
    expect(html).toContain('90.0%')
  })
  it('uses the same status colors and order in the account filters', () => {
    const account = { id: 'account', has_token: true, schedulable: true }
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <FleetPulse
          filter='protection'
          now={10_000}
          onFilter={() => {}}
          vms={[
            { ...account, account_health: { status: 'login_required' } },
            { ...account, account_health: { status: 'degraded' } },
            { ...account, resident_protection: { login_at: 1_000, reached_5h_reset_at: 9_000 } },
            account,
          ]}
        />
      </TooltipProvider>
    )
    expect(html).toMatch(/正常.*账号保护冷却.*降智冷却.*掉登录/)
    expect(html).toMatch(/aria-pressed="true"[^>]+--zc:var\(--status-protection-solid\)/)
    expect(html).toContain('--zc:var(--status-caution-solid)')
    expect(html).toContain('--zc:var(--red-4)')
  })
  it('renders unclassified request counts neutrally and shows actual success and failure counts', () => {
    const week = { known: false, req: 5, success: 0, fail: 0, tok: 0, cost: 0 }
    const unknown = renderToStaticMarkup(
      <AccountRequestReadout today={1} week={week} />
    )
    expect(unknown).toContain('5 req · 未分类')
    expect(unknown).not.toContain('status-ok-bg')
    const known = renderToStaticMarkup(
      <AccountRequestReadout
        today={1}
        week={{ ...week, known: true, success: 2, fail: 3 }}
      />
    )
    expect(known).toContain('status-ok-bg')
    expect(known).toContain('status-bad-bg')
    expect(known).toMatch(/>2<\/span>/)
    expect(known).toMatch(/>3<\/span>/)
  })
  it('uses identical card shells for account and provider at every density', () => {
    for (const size of ['s', 'm', 'l'] as const) {
      const account = renderToStaticMarkup(
        <AccountCardSurface size={size} aria-label='account'>
          identity
        </AccountCardSurface>
      )
      const provider = renderToStaticMarkup(
        <AccountCardSurface size={size} aria-label='provider'>
          identity
        </AccountCardSurface>
      )
      expect(account.replace('account', 'provider')).toBe(provider)
      expect(account).toContain('data-account-size="' + size + '"')
    }
  })
  it('shares reordered column widths, cell padding and action alignment', () => {
    const props = {
      order: ['usage', 'vm'] as const,
      classes: {
        usage: 'w-usage',
        vm: 'w-vm',
        sched: '',
        type: '',
        status: '',
        req: '',
        cost: '',
        actions: 'w-actions',
      },
      cells: { usage: 'quota', vm: 'identity' },
      actions: 'menu',
    }
    const row = renderToStaticMarkup(<AccountTableRow {...props} />)
    expect(row.indexOf('quota')).toBeLessThan(row.indexOf('identity'))
    expect(row).toContain('data-account-cell="usage"')
    expect(row).toContain('flex justify-end')
    expect(row).toContain('data-account-row')
  })
})

describe('account cooldown and batch output', () => {
  it('groups a reauthorized account under protection until its Pelican retest is due', () => {
    const due = 1_900_000_000_000
    const vm: Vm = {
      id: 'vm-reauthed', platform: 'openai', has_token: true,
      account_health: { status: 'testing', trigger: 'reauthorization', next_test_at: new Date(due).toISOString() },
    }
    expect(residentProtectionUntil(vm, due - 1)).toBe(due)
    expect(zoneOf(vm, due - 1)).toBe('protection')
    expect(zoneOf(vm, due)).not.toBe('protection')
  })

  it('shows login protection and quota reset protection on their independent clocks', () => {
    const login = 1_000_000
    const reset = login + 900_000
    const vm: Vm = {
      id: 'vm-protected', platform: 'openai', has_token: true,
      resident_protection: { login_at: login, reached_5h_reset_at: reset },
    }
    expect(accountCooldownTone(vm, login)).toMatchObject({ text: '账号保护冷却', cls: 'protection' })
    const nextReset = reset + 5 * 3_600_000
    expect(residentProtectionUntil(vm, reset)).toBe(nextReset)
    const policy = {
      limit_5h: 0.95, limit_7d: 1, max_concurrency: 2, max_rpm: 0, max_sessions: 0,
      reason: null, restricted_until: null, concurrency_override: false, rpm_override: false,
      sessions_override: false, login_protection_minutes: 10, reset_protection_minutes: 30,
    }
    const configured = { ...vm, openai_quota_policy: policy }
    expect(residentProtectionUntil(configured, login)).toBe(login + 600_000)
    expect(residentProtectionUntil(configured, reset)).toBe(reset + 1_800_000)
    expect(residentProtectionUntil({
      ...vm, openai_quota_policy: { ...policy, reset_protection_enabled: false, login_protection_enabled: false },
    }, reset)).toBe(0)
    expect(accountCooldownTone(vm, nextReset - 1)?.cls).toBe('protection')
    expect(accountCooldownTone(vm, nextReset)).toBeNull()
    expect(accountCooldownTone({ ...vm, resident_protection: { login_at: login, login_cleared_at: login + 1 } }, login + 2)).toBeNull()
    const weekly = {
      ...vm, client_account: { has_5h_limit: false, synced_at: login, plan: 'team', quota_observed_at: login },
    }
    expect(residentProtectionUntil(weekly, reset)).toBe(login + 3 * 3_600_000)
    expect(accountCooldownTone(weekly, login + 3 * 3_600_000)).toBeNull()
  })

  it('distinguishes yellow degraded, blue protection and red login states', () => {
    const vm = {
      id: 'vm-test',
      has_token: true,
      resident_protection: { login_at: 10, reached_5h_reset_at: 90 },
    }
    expect(accountCooldownTone(vm, 100)).toMatchObject({
      text: '账号保护冷却',
      cls: 'protection',
    })
    expect(
      accountCooldownTone(
        { ...vm, account_health: { status: 'degraded' } },
        100
      )
    ).toMatchObject({ text: '降智冷却', cls: 'caution' })
    const login = {
      ...vm,
      account_health: { status: 'login_required' as const },
    }
    const tone = accountCooldownTone(login, 100)
    expect(fleetGroup(login)).toBe('revoke')
    expect(tone).toMatchObject({ text: '掉登录', cls: 'login' })
    expect(tone && renderToStaticMarkup(<StatusMark tone={tone} />)).toContain(
      'var(--red-3)'
    )
  })

  it('uses distinct state marks for quota limits and inactive accounts, including weekly-only plans', () => {
    const vm: Vm = {
      id: 'vm-test', platform: 'openai', has_token: true, has_refresh: true,
      utilization_5h: 0.95, utilization_7d: 0.5,
      availability: { key: 'quota', usable: true, reason: 'quota_5h_local' },
    }
    const quota = poolStatus(vm)
    expect(quota).toMatchObject({ cls: 'quota', text: '5h 耗尽' })
    expect(renderToStaticMarkup(<StatusMark tone={quota} />)).toContain('var(--status-quota)')
    expect(zoneOf(vm)).toBe('quota')
    const off = { ...vm, schedulable: false, schedule_manual: true }
    expect(accountStatus(off)).toMatchObject({ cls: 'off', text: '停用' })
    expect(zoneOf(off)).toBe('off')
    const manual = { ...vm, manual_cooldown: { reason: 'manual', until: null } }
    expect(accountStatus(manual)).toMatchObject({ cls: 'off', text: '手动冷却' })
    expect(zoneOf(manual)).toBe('manual')
    const weekly: Vm = {
      ...vm, utilization_7d: 1,
      client_account: { plan: 'team', synced_at: 1, quota_observed_at: 1, has_5h_limit: false },
      availability: { key: 'quota', usable: true, reason: 'quota_7d_local' },
    }
    expect(poolStatus(weekly)).toMatchObject({ cls: 'quota', text: '7d 耗尽' })
    expect(poolStatus({ ...weekly, client_account: undefined })).toMatchObject({
      cls: 'quota', text: '7d 耗尽',
    })
    expect(poolStatus({ ...vm, availability: { key: 'quota', usable: true, reason: 'quota_unknown_header' } }))
      .toMatchObject({ cls: 'quota', text: '额度耗尽' })
    expect(vmWindows(weekly)[0]).toMatchObject({ key: '5h', pct: null, note: '无限制', reset: null })
    expect(poolQuota([weekly]).windows[0].segs).toHaveLength(0)
  })

  it('renders each completed pelican directly inside its account tile', () => {
    const html = renderToStaticMarkup(
      <BatchResultTile
        item={{
          state: 'done',
          vm: { id: 'vm-preview', name: 'Preview account' },
          result: {
            ok: true,
            text: '<svg viewBox="0 0 50 50"><title>Pelican fixture</title></svg>',
            log: [],
            duration_ms: 42,
          },
        }}
        allowReview
      />
    )
    expect(html).toContain('<article')
    expect(html).toContain('Preview account')
    expect(html).toContain('Pelican fixture')
    expect(html).toContain('sandbox="allow-scripts"')
    expect(html).toContain('loading="lazy"')
  })
})
