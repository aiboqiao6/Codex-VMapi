import type { Vm } from '@/types/panel-vm'
import { isCodexVm } from '@/lib/vm-kind'
import { CodexCredentialPanel } from './codex-credential-panel'
import { DockerBrowserPanel } from './docker-browser-panel'
import { EnableDockerBrowser } from './enable-docker-browser'

export type CommitResult = { oauth_email?: string; vm?: Vm }

/** Each platform keeps login and credential import within its own account environment. */
export function CredentialPanel({
  vm,
  onCommitted,
}: {
  vm: Vm
  onCommitted?: (data: CommitResult, vmId: string, what: string) => void
  showConvert?: boolean
}) {
  if (!isCodexVm(vm))
    return null
  if (vm.browser_environment?.schema === 1)
    return (
      <div className='space-y-5'>
        <DockerBrowserPanel
          vm={vm}
          onCompleted={() => onCommitted?.({}, vm.id, '官方登录完成')}
        />
        <CodexCredentialPanel
          vm={vm}
          onCommitted={onCommitted}
        />
      </div>
    )
  return (
    <div className='space-y-4'>
      <EnableDockerBrowser vm={vm} onEnabled={(current) => onCommitted?.({ vm: current }, vm.id, 'Docker 浏览器已启用')} />
      <CodexCredentialPanel vm={vm} onCommitted={onCommitted} />
    </div>
  )
}
