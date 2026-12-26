import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { patchVm } from '@/lib/api'
import { isCodexVm } from '@/lib/vm-kind'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { Field } from '@/features/vm/detail-section-primitives'
import { vmQueryOptions, vmsListQueryOptions } from '@/features/vm/queries'
import { useVmPerms } from '@/features/vm/vm-perms'

const LEVELS = Array.from({ length: 10 }, (_, i) => i + 1)

/** GPT also updates its actual selection weight; null restores its default. */
export function VmPrioritySetting({ vm }: { vm: Vm }) {
  const qc = useQueryClient()
  const selectId = useId()
  const canEdit = useVmPerms().admin
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('auto')
  const level = vm.schedule_level
  const valid = typeof level === 'number' && LEVELS.includes(level)
  const manual = vm.schedule_level_mode === 'manual'
  const configured = manual && valid ? String(level) : 'auto'
  const weightSynced = !isCodexVm(vm) || Number(vm.weight ?? 1) === (configured === 'auto' ? 1 : Number(configured))
  const effectiveLevel = Number(isCodexVm(vm) ? (vm.weight ?? 1) : level)
  const current =
    typeof effectiveLevel === 'number' && Number.isInteger(effectiveLevel) && effectiveLevel >= 1
      ? `${effectiveLevel} 级 · ${manual ? '手动' : '自动'}`
      : '—'

  const save = useMutation({
    mutationFn: (selection: string) => {
      const next = selection === 'auto' ? null : Number(selection)
      if (next !== null && !LEVELS.includes(next)) {
        throw new Error('请选择 1–10 级或自动')
      }
      return patchVm(vm.id, {
        schedule_level: next,
        ...(isCodexVm(vm) ? { weight: next ?? 1 } : {}),
      })
    },
    onSuccess: async (_data, selection) => {
      toast.success(selection === 'auto' ? '优先级已恢复自动，在线生效' : `优先级已设为 ${selection} 级，在线生效`)
      await Promise.all([
        qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey }),
        qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
      ])
      setOpen(false)
    },
    onError: (error: Error) => toast.error(error.message || '优先级更新失败'),
  })

  return (
    <Field label="优先级" compact>
      <div className="flex flex-wrap items-center gap-2">
        <span>{current}</span>
        {canEdit ? (
          <Dialog
            open={open}
            onOpenChange={(next) => {
              if (!save.isPending) setOpen(next)
            }}
          >
            <DialogTrigger asChild>
              <Button size="sm" variant="outline" aria-label="修改优先级" onClick={() => setValue(configured)}>
                修改
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-sm">
              <DialogHeader>
                <DialogTitle>修改账号优先级</DialogTitle>
                <DialogDescription>数值越大越优先，10 级最高。保存后在线生效，无需重启服务。</DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor={selectId}>调度优先级</Label>
                <Select value={value} onValueChange={setValue} disabled={save.isPending}>
                  <SelectTrigger id={selectId} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">{'自动（默认优先级）'}</SelectItem>
                    {LEVELS.map((n) => (
                      <SelectItem key={n} value={String(n)}>
                        {n} 级{n === 10 ? '（最高）' : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">当前：{current}</p>
              </div>
              <DialogFooter>
                <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => setOpen(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  loading={save.isPending}
                  disabled={save.isPending || (value === configured && weightSynced)}
                  onClick={() => save.mutate(value)}
                >
                  保存
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        ) : null}
      </div>
    </Field>
  )
}
