import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ChoiceTiles, type Choice } from '@/components/choice-tiles'

export type DockerHardware = {
  resources: { memory?: string; docker_cpus?: number }
  identity: Record<string, string>
  restart_required?: boolean
}
const fields = [
  ['hostname', '主机名'],
  ['machine_id', 'machine-id'],
  ['mac', 'MAC 地址'],
  ['cpu_brand', '设备 CPU 名称'],
  ['logical_cpus', '设备逻辑 CPU 数'],
  ['physical_cores', '设备物理核心数'],
  ['ram_gb', '设备内存（GB）'],
  ['disk_model', '磁盘型号'],
  ['disk_serial', '磁盘序列号'],
  ['sys_vendor', '设备厂商'],
  ['product_name', '设备型号'],
  ['product_serial', '设备序列号'],
  ['product_uuid', '设备 UUID'],
  ['board_vendor', '主板厂商'],
  ['board_name', '主板型号'],
  ['bios_vendor', 'BIOS 厂商'],
  ['bios_version', 'BIOS 版本'],
] as const
function ResourceChoices({
  label,
  value,
  choices,
  onChange,
  compact,
}: {
  label: string
  value: string
  choices: Choice<string>[]
  onChange: (value: string) => void
  compact: boolean
}) {
  return compact ? (
    <Select
      value={value}
      onValueChange={onChange}
      disabled={choices.every((choice) => choice.disabled)}
    >
      <SelectTrigger aria-label={label} className='w-full'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.title}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  ) : (
    <ChoiceTiles
      label={label}
      layout='list'
      value={value}
      onChange={onChange}
      choices={choices}
    />
  )
}

export function DockerHardwareFields({
  value,
  onChange,
  disabled = false,
  prefix,
  creation = false,
}: {
  value: DockerHardware
  onChange: (value: DockerHardware) => void
  disabled?: boolean
  prefix: string
  creation?: boolean
}) {
  return (
    <div className='space-y-4'>
      <fieldset className='grid gap-4 sm:grid-cols-2' disabled={disabled}>
        <div className='space-y-2'>
          <Label>内存上限</Label>
          <ResourceChoices
            label='内存上限'
            compact={creation}
            value={value.resources.memory || ''}
            onChange={(memory) =>
              onChange({ ...value, resources: { ...value.resources, memory } })
            }
            choices={[
              ...new Set([
                '',
                '256m',
                '512m',
                '1g',
                '2g',
                '4g',
                '8g',
                '16g',
                '32g',
                '64g',
                '128g',
                ...(value.resources.memory ? [value.resources.memory] : []),
              ]),
            ]
              .filter((memory) => !creation || memory !== '')
              .map((memory) => ({
                value: memory,
                title: memory
                  ? memory.endsWith('g')
                    ? parseInt(memory) + ' GiB'
                    : parseInt(memory) + ' MiB'
                  : '跟随默认',
                disabled,
              }))}
          />
        </div>
        <div className='space-y-2'>
          <Label>CPU 配额</Label>
          <ResourceChoices
            label='CPU 配额'
            compact={creation}
            value={
              value.resources.docker_cpus == null
                ? ''
                : String(value.resources.docker_cpus)
            }
            onChange={(cpu) =>
              onChange({
                ...value,
                resources: {
                  ...value.resources,
                  docker_cpus: cpu === '' ? undefined : Number(cpu),
                },
              })
            }
            choices={[
              ...new Set([
                '',
                '0.5',
                '1',
                '2',
                '4',
                '8',
                '16',
                '0',
                ...(value.resources.docker_cpus != null
                  ? [String(value.resources.docker_cpus)]
                  : []),
              ]),
            ]
              .filter((cpu) => !creation || cpu !== '')
              .map((cpu) => ({
                value: cpu,
                title:
                  cpu === '' ? '跟随默认' : cpu === '0' ? '不限' : cpu + ' CPU',
                disabled,
              }))}
          />
        </div>
      </fieldset>
      {!creation && (
        <p className='text-xs text-muted-foreground'>
          CPU
          和内存是容器资源限制，支持在线调整。磁盘使用宿主目录，当前没有独立容量配额。
        </p>
      )}
      <details>
        <summary className='cursor-pointer text-sm font-medium'>
          自定义设备资料与指纹
        </summary>
        <p className='my-2 text-xs text-muted-foreground'>
          创建时留空沿用自动生成值；设备资料不会改变宿主 CPU
          或内核。资料文件可在线更新，主机名、MAC 和 machine-id
          的完整生效需要下次停止后启动账号；客户端已缓存的值也需重启后读取。
        </p>
        <div className='grid gap-3 sm:grid-cols-2'>
          {fields.map(([key, label]) => (
            <div key={key} className='space-y-1'>
              <Label htmlFor={`${prefix}-${key}`}>{label}</Label>
              {['logical_cpus', 'physical_cores', 'ram_gb'].includes(key) ? (
                <Select
                  value={value.identity[key] || '__auto__'}
                  onValueChange={(next) =>
                    onChange({
                      ...value,
                      identity: {
                        ...value.identity,
                        [key]: next === '__auto__' ? '' : next,
                      },
                    })
                  }
                  disabled={disabled}
                >
                  <SelectTrigger id={prefix + '-' + key} aria-label={label}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='__auto__'>自动生成</SelectItem>
                    {[
                      ...new Set([
                        '1',
                        '2',
                        '4',
                        '8',
                        '16',
                        '32',
                        '64',
                        '128',
                        '256',
                        ...(value.identity[key] ? [value.identity[key]] : []),
                      ]),
                    ].map((option) => (
                      <SelectItem key={option} value={option}>
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  id={`${prefix}-${key}`}
                  maxLength={128}
                  value={value.identity[key] || ''}
                  placeholder='创建时自动生成'
                  disabled={disabled}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      identity: { ...value.identity, [key]: e.target.value },
                    })
                  }
                />
              )}
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}
