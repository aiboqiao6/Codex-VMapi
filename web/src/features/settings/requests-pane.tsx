import { SettingRow } from '@/components/setting-row'
import { SettingsNumber } from './settings-number'

type Block = Record<string, unknown>
const fields = [
  [
    'max_same_account_retries',
    '同账号重试上限',
    3,
    0,
    16,
    '仅重试可恢复错误；0 关闭。已向客户端输出后不会重放请求。',
  ],
  [
    'same_account_retry_delay_ms',
    '同账号重试间隔（毫秒）',
    100,
    0,
    10000,
    '仅影响后续重试，不延迟首次请求。',
  ],
] as const

export function RequestsPane({
  failover,
  pool,
  disabled,
  onFailover,
  onPool,
}: {
  failover: Block
  pool: Block
  disabled: boolean
  onFailover: (value: Block) => void
  onPool: (value: Block) => void
}) {
  return (
    <section className='space-y-4 rounded-lg border p-4'>
      <div>
        <h3 className='font-medium'>请求与报错</h3>
        <p className='mt-1 text-sm text-muted-foreground'>
          会话无可用账号时持续排队，直到有账号可用或客户端断开。已输出的请求不自动重放。
        </p>
      </div>
      <div className='divide-y'>
        {fields.map(([key, label, fallback, min, max, desc]) => (
          <SettingRow key={key} label={label} desc={desc}>
            <SettingsNumber
              aria-label={label}
              className='w-28'
              min={min}
              max={max}
              step={1}
              value={failover[key] ?? fallback}
              disabled={disabled}
              onChange={(value) => onFailover({ ...failover, [key]: value })}
            />
          </SettingRow>
        ))}
        <SettingRow
          label='辅助请求等待（毫秒）'
          desc='仅用于辅助接口和指定账号的请求，不限制普通会话的排队时长。'
        >
          <SettingsNumber
            aria-label='辅助请求等待（毫秒）'
            className='w-28'
            min={1000}
            max={120000}
            step={1}
            value={pool.fallback_wait_timeout_ms ?? 30000}
            disabled={disabled}
            onChange={(value) =>
              onPool({ ...pool, fallback_wait_timeout_ms: value })
            }
          />
        </SettingRow>
      </div>
    </section>
  )
}
