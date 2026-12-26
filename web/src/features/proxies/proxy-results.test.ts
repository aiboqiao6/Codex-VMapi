import { describe, expect, it } from 'vitest'
import {
  bindOutcome,
  deleteConfirmText,
  disableConfirmText,
  editOutcome,
  geoOneOutcome,
  probeAllOutcome,
  probeOneOutcome,
} from './proxy-results'

describe('proxy action outcomes', () => {
  it('shows the city as location and labels the timezone separately', () => {
    expect(
      geoOneOutcome({
        geo: {
          country: 'United States',
          country_code: 'US',
          city: 'Los Angeles',
          timezone: 'America/Los_Angeles',
        },
      })
    ).toEqual({
      level: 'success',
      text: '出口位置 US · Los Angeles；时区 America/Los_Angeles',
    })
    expect(
      geoOneOutcome({
        geo: {
          country_code: 'US',
          city: 'Dover',
          timezone: 'America/New_York',
        },
      }).text
    ).toBe('出口位置 US · Dover；时区 America/New_York')
  })

  it('handles missing location fields without treating a timezone as a city', () => {
    expect(
      geoOneOutcome({ geo: { timezone: 'America/Los_Angeles' } }).text
    ).toBe('已检测；时区 America/Los_Angeles')
    expect(geoOneOutcome({}).text).toBe('已检测')
  })
  it('warns when the slot reload after binding failed', () => {
    const out = bindOutcome('vm-1 已绑定', { ok: false, error: 'boot timeout' })
    expect(out.level).toBe('warning')
    expect(out.text).toContain('boot timeout')
    expect(out.text).toContain('停止调度')
    expect(bindOutcome('vm-1 已绑定', null).level).toBe('success')
    expect(bindOutcome('vm-1 已绑定', { ok: true }).level).toBe('success')
  })

  it('reports a failed egress restart after editing a proxy', () => {
    const out = editOutcome({
      workers: [],
      egress: { ok: false, error: 'egress_restart_failed' },
    })
    expect(out.level).toBe('warning')
    expect(out.text).toContain('出口转发重启失败')
    expect(editOutcome({ workers: [], egress: null }).level).toBe('success')
    expect(
      editOutcome({ workers: [], egress: null, core_restarted: true })
    ).toEqual({
      level: 'success',
      text: '已保存，节点内核已重启',
    })
  })

  it('lists failed slot reloads after editing a proxy', () => {
    const out = editOutcome({
      workers: [
        { vm_id: 'vm-1', ok: false },
        { vm_id: 'vm-2', ok: true },
      ],
    })
    expect(out.text).toContain('1 台槽位重载失败：vm-1')
  })

  it('does not call an in-progress probe finished', () => {
    const busy = probeAllOutcome({ ok: false, error: 'probe_in_progress' })
    expect(busy.level).toBe('info')
    expect(busy.text).not.toContain('完成')
    const done = probeAllOutcome({
      ok: true,
      total: 2,
      results: [{ ok: true }, { ok: false }],
    })
    expect(done).toEqual({ level: 'success', text: '代理探测完成 1/2' })
  })

  it('does not report a failed one-off probe as connected', () => {
    expect(
      probeOneOutcome({
        probe: {
          ok: false,
          route_mode: 'local_proxy',
          error: 'probe_transport_error:timeout',
        },
      })
    ).toEqual({
      level: 'error',
      text: '测通失败：probe_transport_error:timeout',
    })
    expect(
      probeOneOutcome({
        probe: { ok: true, route_mode: 'local_proxy' },
      })
    ).toEqual({ level: 'success', text: '已测通 · 经本机代理' })
  })

  it('spells out that bound slots stop scheduling', () => {
    expect(disableConfirmText(3)).toContain('3 台槽位会全部停止调度')
    expect(deleteConfirmText(2)).toContain('2 台槽位会解绑并停止调度')
  })
})
