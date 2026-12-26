import { Input } from '@/components/ui/input'

export function SettingsNumber({
  value,
  onChange,
  ...props
}: Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange'> & {
  value: unknown
  onChange: (value: number | '') => void
}) {
  return (
    <Input
      {...props}
      type='number'
      value={typeof value === 'number' && Number.isFinite(value) ? value : ''}
      onChange={(event) =>
        onChange(
          Number.isFinite(event.target.valueAsNumber)
            ? event.target.valueAsNumber
            : ''
        )
      }
    />
  )
}
