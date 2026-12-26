import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { patchVm } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { SettingRow } from '@/components/setting-row'
import { AccountReviewDialog } from './account-review'
import { useVmPerms } from './vm-perms'

const labels = {
  testing: '鹈鹕待测／评审中',
  degraded: '降智冷却',
  login_required: '掉登录',
  review_required: '待复查／人工评审',
  healthy: '正常',
}

export function AccountTestPolicy({ vm }: { vm: Vm }) {
  const qc = useQueryClient()
  const [reviewOpen, setReviewOpen] = useState(false)
  const perms = useVmPerms()
  const mutation = useMutation({
    mutationFn: (enabled: boolean) =>
      patchVm(vm.id, { account_testing_enabled: enabled }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['panel', 'vm', vm.id] })
      void qc.invalidateQueries({ queryKey: ['panel', 'vms'] })
      toast.success('账号复查策略已保存')
    },
    onError: (error: Error) => toast.error(error.message),
  })
  return (
    <section className='space-y-2 rounded-lg border p-3'>
      <SettingRow
        label='过载后鹈鹕复查'
        desc='过载后复查使用单账号测试队列。账号席位用满时，复查优先于该账号的业务请求。'
      >
        <Switch
          checked={vm.account_testing_enabled !== false}
          disabled={!perms.admin || mutation.isPending}
          aria-label='此账号过载后鹈鹕复查'
          onCheckedChange={(enabled) => mutation.mutate(enabled)}
        />
      </SettingRow>
      {vm.account_health ? (
        <div
          className={cn(
            'text-xs',
            vm.account_health.status === 'login_required'
              ? 'text-red-3'
              : 'text-caution-3'
          )}
          role='status'
        >
          <span className='font-medium'>
            {vm.account_health.trigger === 'test_failure' &&
            vm.account_health.failure_kind === 'overloaded'
              ? '过载冷却'
              : labels[vm.account_health.status]}
          </span>
          {vm.account_health.reason ? ` · ${vm.account_health.reason}` : ''}
          {vm.account_health.next_test_at
            ? ` · 下次复查 ${new Date(vm.account_health.next_test_at).toLocaleString()}`
            : ''}
        </div>
      ) : null}
      {(vm.test_queue || 0) > 0 ? (
        <p className='text-xs text-muted-foreground'>
          测试排队 {vm.test_queue}，等待全局测试席位
        </p>
      ) : null}
      {perms.admin &&
      vm.account_health?.status === 'review_required' &&
      vm.account_health.review_id ? (
        <>
          <Button size='sm' onClick={() => setReviewOpen(true)}>
            查看结果并人工评审
          </Button>
          <AccountReviewDialog
            vmId={vm.id}
            name={vm.name || vm.id}
            open={reviewOpen}
            onOpenChange={setReviewOpen}
          />
        </>
      ) : null}
    </section>
  )
}
