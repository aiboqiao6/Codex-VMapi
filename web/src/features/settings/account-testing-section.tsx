import { useId } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { SettingRow } from '@/components/setting-row'
import { PELICAN_PROMPT } from '@/features/vm/gateway-account-chat'
import { SettingsNumber } from './settings-number'

type Block = Record<string, unknown>

export function AccountTestingSection({
  value,
  onChange,
  disabled = false,
}: {
  value: Block
  onChange: (value: Block) => void
  disabled?: boolean
}) {
  const id = useId()
  const update = (patch: Block) => onChange({ ...value, ...patch })
  const numeric = (
    key: string,
    label: string,
    fallback: number,
    min: number,
    max: number,
    step = 1
  ) => (
    <div className='space-y-1.5' key={key}>
      <Label htmlFor={`${id}-${key}`}>{label}</Label>
      <SettingsNumber
        id={`${id}-${key}`}
        type='number'
        min={min}
        max={max}
        step={step}
        value={value[key] ?? fallback}
        disabled={disabled}
        onChange={(next) => update({ [key]: next })}
      />
    </div>
  )
  return (
    <section className='space-y-4 rounded-lg border p-4'>
      <h3 className='font-medium'>账号测试与降智冷却</h3>
      <SettingRow
        label='过载隔离与自动复查'
        desc='业务请求或测试遇到 serverOverloaded 时隔离账号。业务过载触发一次复查；测试再次出错则延后重试，避免递归测试。关闭后不再触发新的自动保护，已有隔离状态保留。'
      >
        <Switch
          checked={value.enabled !== false}
          disabled={disabled}
          aria-label='过载隔离与自动复查'
          onCheckedChange={(enabled) => update({ enabled })}
        />
      </SettingRow>
      <p className='text-xs text-muted-foreground'>
        批量测试按设定的并发数从队列取账号。发生席位冲突时，优先运行测试，并中断同账号占用席位的低优先级请求。复查成功后仍需在账号页人工评审。
      </p>
      <div className='grid gap-3 sm:grid-cols-2'>
        {numeric(
          'retest_interval_hours',
          '降智后复测间隔（小时）',
          48,
          0.1,
          8760,
          0.1
        )}
        {numeric(
          'error_retry_minutes',
          '测试出错后重试间隔（分钟）',
          60,
          1,
          10080
        )}
        {numeric(
          'notification_cooldown_seconds',
          '同类异常通知最小间隔（秒）',
          300,
          10,
          86400
        )}
        <div className='space-y-1.5'>
          <Label htmlFor={`${id}-effort`}>测试推理强度</Label>
          <select
            id={`${id}-effort`}
            className='h-9 w-full rounded-md border bg-background px-3 text-sm'
            disabled={disabled}
            value={String(value.reasoning_effort || 'high')}
            onChange={(event) =>
              update({ reasoning_effort: event.target.value })
            }
          >
            {['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map((level) => (
              <option key={level}>{level}</option>
            ))}
          </select>
        </div>
        {['model'].map((key) => (
          <div className='space-y-1.5' key={key}>
            <Label htmlFor={`${id}-${key}`}>
              {
                {
                  model: '绘图模型（留空沿用触发请求）',
                }[key]
              }
            </Label>
            <Input
              id={`${id}-${key}`}
              value={String(value[key] || '')}
              maxLength={200}
              disabled={disabled}
              onChange={(event) => update({ [key]: event.target.value })}
            />
          </div>
        ))}
      </div>
      <div className='space-y-1.5'>
        <Label htmlFor={`${id}-prompt`}>全局鹈鹕提示词</Label>
        <Textarea
          id={`${id}-prompt`}
          maxLength={16000}
          value={String(value.prompt ?? PELICAN_PROMPT)}
          disabled={disabled}
          onChange={(event) => update({ prompt: event.target.value })}
        />
      </div>
    </section>
  )
}
