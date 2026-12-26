import { SettingRow } from '@/components/setting-row'
import { AccountTestingSection } from './account-testing-section'
import { SettingsNumber } from './settings-number'

type Block = Record<string, unknown>
export function AccountsPane({
  console: ui,
  testing,
  disabled,
  onConsole,
  onTesting,
}: {
  console: Block
  testing: Block
  disabled: boolean
  onConsole: (next: Block) => void
  onTesting: (next: Block) => void
}) {
  return (
    <div className='space-y-4'>
      <section className='space-y-3 rounded-lg border p-4'>
        <h3 className='font-medium'>账号列表</h3>
        <SettingRow
          label='自动刷新间隔（秒）'
          desc='0 关闭列表轮询，可手动刷新；实时并发事件仍会更新。'
        >
          <SettingsNumber
            aria-label='账号列表刷新间隔'
            className='w-28'
            type='number'
            min={0}
            max={120}
            disabled={disabled}
            value={ui.account_refresh_seconds ?? 5}
            onChange={(value) =>
              onConsole({
                ...ui,
                account_refresh_seconds: value,
              })
            }
          />
        </SettingRow>
      </section>
      <AccountTestingSection
        value={testing}
        disabled={disabled}
        onChange={onTesting}
      />
    </div>
  )
}
