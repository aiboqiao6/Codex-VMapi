import { listVms, getVm, persistVmRuntime } from './vm-registry.mjs'
import { startSlotReady } from './slot-runtime.mjs'

/** Restore each running intent independently; an unavailable exit cannot abort gateway startup. */
export async function restoreNativeAccounts(
  root,
  {
    routing = {},
    list = listVms,
    get = getVm,
    start = startSlotReady,
    persist = persistVmRuntime,
    warn = console.warn,
  } = {},
) {
  const result = { restored: [], failed: [] }
  for (const summary of list(root)) {
    try {
      const vm = get(root, summary.id)
      if (vm?.status !== 'running' || vm.codex_backend !== 'official_native' || vm.native_handoff_required !== false)
        continue
      const boot = await start(vm, root, { routing, timeoutMs: 30000 })
      if (!boot?.ok) {
        const code = /^[a-zA-Z0-9_-]{1,80}$/.test(boot?.code || '') ? boot.code : 'native_account_restore_failed'
        result.failed.push({ id: vm.id, code })
        warn('[native-account] restore deferred; gateway startup continues', { vm_id: vm.id, code })
        continue
      }
      if (vm.runtime) persist(root, vm.id, vm.runtime)
      result.restored.push(vm.id)
    } catch {
      const code = 'native_account_restore_failed'
      result.failed.push({ id: summary.id, code })
      warn('[native-account] restore deferred; gateway startup continues', { vm_id: summary.id, code })
    }
  }
  return result
}
