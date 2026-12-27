import { Clock3, Gauge, RefreshCw, ShieldCheck } from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { SettingRow } from '@/components/setting-row'
import { protectionNumbers, protectionSwitches } from './protection-values'
import { RatioSetting } from './quota-controls'
import { OPENAI_DEFAULTS, type Obj } from './quota-values'
import { PaneSection } from './scheduler-controls'
import { SettingsNumber } from './settings-number'

export function QuotaProtectionPane({
  quota,
  disabled,
  onChange,
}: {
  quota: Obj
  disabled: boolean
  onChange: (patch: Obj) => void
}) {
  if (!('reset_threshold_percent' in quota))
    return (
      <p role='status' className='rounded-lg border p-4 text-sm'>
        等待网关加载额度保护设置。若刚完成更新，请在网关重启后刷新页面。
      </p>
    )

  const toggle = (
    key: (typeof protectionSwitches)[number],
    label: string,
    desc: string
  ) => (
    <SettingRow label={label} desc={desc}>
      <Switch
        aria-label={label}
        disabled={disabled}
        checked={quota[key] === true}
        onCheckedChange={(checked) => onChange({ [key]: checked })}
      />
    </SettingRow>
  )
  const numeric = (key: keyof typeof protectionNumbers, desc: string) => {
    const [label, min, max, unit] = protectionNumbers[key]
    return (
      <SettingRow label={label} desc={desc}>
        <div className='flex items-center gap-2'>
          <SettingsNumber
            aria-label={label}
            min={min}
            max={max}
            step={1}
            value={quota[key]}
            disabled={disabled}
            className='w-24 text-right tabular-nums'
            onChange={(value) => onChange({ [key]: value })}
          />
          <span className='w-16 text-xs text-muted-foreground'>{unit}</span>
        </div>
      </SettingRow>
    )
  }
  const five = Number(quota.limit_5h)
  const week = Number(quota.limit_7d)
  const margin = Number(quota.near_limit_points)
  const near = Math.round(five * 100) - margin
  return (
    <div className='space-y-4'>
      <PaneSection
        icon={Gauge}
        title='当前窗口用量上限'
        desc='达到上限后暂停分配新请求，直到对应窗口重置。这里与「OAuth 准入与配额」共用同一份设置。'
      >
        <div className='grid gap-5 sm:grid-cols-2'>
          <RatioSetting
            id='protect-5h'
            label='5 小时用量上限'
            value={five}
            max={95}
            fallback={OPENAI_DEFAULTS.limit_5h}
            onChange={(limit_5h) => onChange({ limit_5h })}
          />
          <RatioSetting
            id='protect-7d'
            label='每周用量上限'
            value={week}
            fallback={OPENAI_DEFAULTS.limit_7d}
            onChange={(limit_7d) => onChange({ limit_7d })}
          />
        </div>
        <div className='divide-y'>
          {numeric(
            'near_limit_points',
            margin > 0 && near >= 0
              ? `5 小时用量达到 ${near}% 后，每次分配前重新读取额度，并限制并发。填 0 关闭。`
              : '设为 0 时，按正常缓存和并发设置调度。'
          )}
          {margin > 0 &&
            numeric(
              'near_limit_concurrency',
              '仅在临近上限时生效，实际并发不会超过账号原有上限。'
            )}
          {toggle(
            'weekly_credits_enabled',
            '允许额外点数放宽周上限',
            '仅在确认有可用点数时生效。5 小时上限和上游限流仍然有效。'
          )}
          {quota.weekly_credits_enabled === true &&
            numeric(
              'credit_cache_minutes',
              '超过这个时间后，需要重新确认点数余额。'
            )}
        </div>
      </PaneSection>
      <PaneSection
        icon={ShieldCheck}
        title='重置后保护'
        desc='达到触发用量只记录重置时间。冷却从重置时开始，仅适用于有 5 小时额度的账号。'
      >
        <div className='divide-y'>
          {toggle(
            'reset_protection_enabled',
            '启用重置后冷却',
            '关闭后暂停记录和执行。重新开启后，仍在有效期内的记录继续生效。'
          )}
          {quota.reset_protection_enabled === true && (
            <>
              {numeric(
                'reset_threshold_percent',
                '按下一次额度读数判断。修改触发用量不会取消已记录的冷却。'
              )}
              {numeric(
                'reset_protection_minutes',
                '从上游的重置时间起算，修改时长也会调整已记录的冷却。'
              )}
            </>
          )}
        </div>
        {quota.reset_protection_enabled === true &&
          Number(quota.reset_threshold_percent) > five * 100 && (
            <p role='status' className='rounded-md bg-muted p-3 text-xs'>
              触发用量高于当前窗口上限，正常调度可能在触发保护前就已停止。
            </p>
          )}
      </PaneSection>
      <PaneSection icon={Clock3} title='登录保护'>
        <div className='divide-y'>
          {toggle(
            'login_protection_enabled',
            '登录后暂停调度',
            '适用于新登录和重新登录。授权失效后的复测和人工评审仍需完成。'
          )}
          {quota.login_protection_enabled === true &&
            numeric(
              'login_protection_minutes',
              '从登录时起算。已安排的授权恢复复测时间保持不变。'
            )}
        </div>
      </PaneSection>
      <PaneSection icon={RefreshCw} title='额度同步与限流'>
        <div className='divide-y'>
          {numeric(
            'quota_cache_seconds',
            '额度读数过期后，分配请求前必须成功刷新。'
          )}
          {numeric(
            'sync_interval_seconds',
            '后台定期同步账号额度。较短的间隔会增加查询次数。'
          )}
          {numeric(
            'rate_limit_seconds',
            '收到 429 后至少等待这段时间。上游指定的重试或额度重置时间更晚时，按更晚的时间恢复。'
          )}
        </div>
      </PaneSection>
      <p className='px-1 text-xs leading-5 text-muted-foreground'>
        以上设置作用于常规调度。速刷账号保留原有例外。手动冷却、维护和上游限制不随设置解除。
      </p>
    </div>
  )
}
