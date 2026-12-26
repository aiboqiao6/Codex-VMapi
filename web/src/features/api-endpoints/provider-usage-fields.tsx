import { useMutation } from '@tanstack/react-query'
import type {
  ProviderUsageQuery,
  ProviderUsageResult,
} from '@/types/panel-api-endpoints'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { usageQueryPayload } from './provider-usage-config'

export function ProviderUsageFields({
  value,
  onChange,
  preview,
}: {
  value: ProviderUsageQuery
  onChange: (value: ProviderUsageQuery) => void
  preview: Record<string, unknown>
}) {
  const patch = (next: Partial<ProviderUsageQuery>) => {
    test.reset()
    onChange({ ...value, ...next })
  }
  const test = useMutation({
    mutationFn: () =>
      api<{ result: ProviderUsageResult }>(
        '/api/panel/api-endpoints/query-usage',
        {
          method: 'POST',
          body: JSON.stringify({
            ...preview,
            usage_query: usageQueryPayload(value),
          }),
        }
      ),
  })
  return (
    <section className='space-y-3'>
      <h3 className='text-sm font-medium'>额度查询</h3>
      <label className='flex items-center gap-2 text-sm'>
        <Checkbox
          checked={value.enabled}
          onCheckedChange={(enabled) => patch({ enabled: enabled === true })}
        />
        启用额度查询
      </label>
      <p className='text-xs text-muted-foreground'>
        单独查询供应商余额或用量，不影响上游调度。默认使用第一把启用的 Key
        及其代理。
      </p>
      {value.enabled ? (
        <>
          <label className='block space-y-1 text-sm'>
            <span>查询模板</span>
            <select
              aria-label='查询模板'
              className='h-9 w-full rounded-md border bg-background px-3 text-sm'
              value={value.template}
              onChange={(e) =>
                patch({
                  template: e.target.value as ProviderUsageQuery['template'],
                })
              }
            >
              <option value='sub2api'>Sub2API · /v1/usage</option>
              <option value='newapi'>New API · /api/user/self</option>
              <option value='custom'>自定义 JSON 接口</option>
            </select>
          </label>
          <label className='block space-y-1 text-sm'>
            <span>查询 Base URL</span>
            <Input
              type='url'
              value={value.base_url || ''}
              onChange={(e) => patch({ base_url: e.target.value })}
              placeholder='留空使用供应商 Base URL'
            />
          </label>
          <label className='block space-y-1 text-sm'>
            <span>
              {value.template === 'newapi'
                ? '查询 Access Token'
                : '查询 API Key'}
            </span>
            <Input
              type='password'
              autoComplete='off'
              value={value.api_key || ''}
              onChange={(e) => patch({ api_key: e.target.value })}
              placeholder={
                value.has_api_key && value.api_key !== null
                  ? '已保存查询凭据，留空保留'
                  : '留空使用上游 API Key'
              }
            />
          </label>
          {value.has_api_key && value.api_key !== null ? (
            <Button
              size='sm'
              variant='ghost'
              onClick={() => patch({ api_key: null })}
            >
              清除独立查询凭据
            </Button>
          ) : null}
          {value.template === 'newapi' ? (
            <>
              <label className='block space-y-1 text-sm'>
                <span>New API 用户 ID</span>
                <Input
                  value={value.user_id || ''}
                  onChange={(e) => patch({ user_id: e.target.value })}
                  placeholder='控制台中的数字用户 ID'
                />
              </label>
              <p className='text-xs text-muted-foreground'>
                使用后台访问令牌，通常不能用推理 Key 代替。按 New API 标准将
                quota / 500000 换算为金额。
              </p>
            </>
          ) : null}
          {value.template === 'custom' ? (
            <>
              <label className='block space-y-1 text-sm'>
                <span>GET 查询路径</span>
                <Input
                  value={value.path || ''}
                  onChange={(e) => patch({ path: e.target.value })}
                  placeholder='/user/balance'
                />
              </label>
              {(['remaining_path', 'used_path', 'total_path'] as const).map(
                (key, index) => (
                  <label key={key} className='block space-y-1 text-sm'>
                    <span>
                      {['剩余额度字段', '已用额度字段', '总额度字段'][index]}
                    </span>
                    <Input
                      value={value[key] || ''}
                      onChange={(e) => patch({ [key]: e.target.value })}
                      placeholder={
                        [
                          'data.balance',
                          'data.used（可选）',
                          'data.total（可选）',
                        ][index]
                      }
                    />
                  </label>
                )
              )}
              <label className='block space-y-1 text-sm'>
                <span>数值除数</span>
                <Input
                  type='number'
                  min='0.000001'
                  value={value.divisor}
                  onChange={(e) => patch({ divisor: Number(e.target.value) })}
                />
              </label>
            </>
          ) : null}
          <div className='grid grid-cols-2 gap-2'>
            <label className='space-y-1 text-sm'>
              <span>额度单位</span>
              <Input
                value={value.unit || ''}
                onChange={(e) => patch({ unit: e.target.value })}
                placeholder='USD'
              />
            </label>
            <label className='space-y-1 text-sm'>
              <span>超时（秒）</span>
              <Input
                type='number'
                min='1'
                max='60'
                value={value.timeout_seconds}
                onChange={(e) =>
                  patch({ timeout_seconds: Number(e.target.value) })
                }
              />
            </label>
          </div>
          <Button
            size='sm'
            variant='outline'
            disabled={test.isPending}
            onClick={() => test.mutate()}
          >
            {test.isPending ? '正在查询…' : '测试额度查询'}
          </Button>
          {test.isError ? (
            <p role='alert' className='text-xs text-destructive'>
              {test.error.message}
            </p>
          ) : null}
          {test.isSuccess ? (
            <p role='status' className='text-xs tabular-nums'>
              {test.data.result.plan_name}{' '}
              {test.data.result.remaining != null
                ? '剩余 ' +
                  test.data.result.remaining +
                  ' ' +
                  test.data.result.unit
                : '已返回方案信息'}
              {test.data.result.used != null
                ? ' · 已用 ' + test.data.result.used
                : ''}
              {test.data.result.total != null
                ? ' / ' + test.data.result.total
                : ''}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  )
}
