import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { SettingRow } from '@/components/setting-row'
import { SettingsNumber } from './settings-number'

type LogsPaneProps = {
  value: Record<string, unknown>
  onChange: (next: Record<string, unknown>) => void
}

export function LogsPane({ value: logging, onChange }: LogsPaneProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>日志</CardTitle>
      </CardHeader>
      <CardContent className='divide-y'>
        <SettingRow label='记录模式'>
          <Select
            value={String(logging.mode || 'normal')}
            onValueChange={(mode) => onChange({ ...logging, mode })}
          >
            <SelectTrigger className='w-40'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='off'>关闭</SelectItem>
              <SelectItem value='normal'>普通</SelectItem>
              <SelectItem value='debug'>Debug</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow label='保留天数'>
          <SettingsNumber
            aria-label='日志保留天数'
            className='w-24'
            type='number'
            min={1}
            max={90}
            value={logging.retain_days ?? 7}
            onChange={(value) =>
              onChange({
                ...logging,
                retain_days: value,
              })
            }
          />
        </SettingRow>
        <SettingRow
          label='Debug 保留天数'
          desc='请求与响应的调试详情；不能超过普通日志保留天数。'
        >
          <SettingsNumber
            aria-label='调试日志保留天数'
            className='w-24'
            type='number'
            min={1}
            max={90}
            value={
              logging.debug_retain_days ??
              Math.min(3, Number(logging.retain_days ?? 7))
            }
            onChange={(value) =>
              onChange({
                ...logging,
                debug_retain_days: value,
              })
            }
          />
        </SettingRow>
        <SettingRow
          label='存储上限 MB'
          desc='0 表示不按体积清理。超出删最旧 debug 行。'
        >
          <SettingsNumber
            aria-label='日志存储上限 MB'
            className='w-24'
            type='number'
            min={0}
            max={102400}
            value={logging.max_mb ?? 2048}
            onChange={(value) =>
              onChange({
                ...logging,
                max_mb: value,
              })
            }
          />
        </SettingRow>
      </CardContent>
    </Card>
  )
}
