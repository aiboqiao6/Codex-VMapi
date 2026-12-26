import { useId } from 'react'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { SettingRow } from '@/components/setting-row'

export function SystemPromptPane({
  value,
  disabled,
  onChange,
}: {
  value: Record<string, unknown>
  disabled: boolean
  onChange: (value: Record<string, unknown>) => void
}) {
  const id = useId()
  const text = typeof value.text === 'string' ? value.text : ''
  return (
    <section className='space-y-4 rounded-lg border p-4'>
      <h3 className='font-medium'>系统提示词</h3>
      <SettingRow
        label='附加系统指令'
        desc='追加到调用方指令之后，保留已有指令、工具声明和权限设置。'
      >
        <Switch
          aria-label='附加系统指令'
          checked={value.enabled === true}
          disabled={disabled}
          onCheckedChange={(enabled) => onChange({ ...value, enabled })}
        />
      </SettingRow>
      <p className='text-sm text-muted-foreground'>
        作用于官方 GPT 客户端和 API 供应商的 Responses / Chat 请求。GPT
        仅新会话采用保存后的内容，已有会话和工具续接沿用原指令；API
        供应商从下一次请求生效。原版 Claude 不应用此设置。
      </p>
      <div className='space-y-2'>
        <Label htmlFor={id}>指令内容</Label>
        <Textarea
          id={id}
          rows={10}
          maxLength={64000}
          value={text}
          disabled={disabled}
          placeholder='填写希望附加的指令；留空时不添加内容'
          onChange={(event) => onChange({ ...value, text: event.target.value })}
        />
        <p className='text-xs text-muted-foreground'>
          {text.length.toLocaleString()} / 64,000 字符 ·{' '}
          {value.enabled === true ? '启用后按上述范围生效' : '当前未启用'}
        </p>
      </div>
    </section>
  )
}
