/**
 * Host-side slot lifecycle. Docker and KVM share slotHost(vm); guest identity
 * / SOCKS / TLS stay inside the rust kernel and must not branch here.
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureCodexKernel, stopCodexKernel, writeCodexKernelConfig } from '../transport/codex-kernel-supervisor.mjs'
import { runtimeKind } from './runtime-kind.mjs'
import { isCodexVm, persistVmRuntime, patchVmRecord } from './vm-registry.mjs'
import { isLocalEgressProxy } from './egress.mjs'
import { vmNodeId } from '../cluster/placement.mjs'
import { hostProxyUrlForVm, slotHost } from './slot-host.mjs'

export { runtimeKind }

function unsupportedOnHost(action) {
  return { ok: false, code: 'remote_unsupported', error: `集群节点上的槽位不支持：${action}` }
}

export function startSlot(vm, projectRoot, opts = {}) {
  return slotHost(vm).start(vm, projectRoot, opts)
}

/**
 * A node slot's sockets are relay paths that the local vms/<id>/run fallback cannot
 * rebuild, so the record must carry them. Callers that only patch status after
 * start (create, import, recreate) would otherwise leave runtime as {type}.
 */
function persistNodeRuntime(vm, projectRoot, boot) {
  if (vmNodeId(vm) && boot?.runtime) persistVmRuntime(projectRoot, vm.id, boot.runtime)
}

export async function startSlotReady(vm, projectRoot, opts = {}) {
  const migrating = vm.runtime_migration_required === true
  if (migrating) {
    if (vm.status === 'running')
      return {
        ok: false,
        code: 'runtime_change_requires_stop',
        error: 'Runtime migration requires an explicit stopped slot',
      }
    opts = { ...opts, recreate: true }
  }
  if (isCodexVm(vm)) {
    if (!slotHost(vm).supports('codex')) return unsupportedOnHost('codex')
    const boot = await (opts.ops?.startSlot || startSlot)(vm, projectRoot, opts)
    if (!boot?.ok) return boot
    if (migrating) {
      patchVmRecord(projectRoot, vm.id, { runtime_migration_required: false })
      vm.runtime_migration_required = false
    }
    persistNodeRuntime(vm, projectRoot, boot)
    if (vm.browser_environment?.schema === 1) return { ok: true, engine: 'codex', runtime: boot.runtime, docker: boot }
    const kernel = await ensureSlotInferenceRuntime(vm, projectRoot, opts)
    if (!kernel.ok) return kernel
    return { ok: true, engine: 'codex', docker: boot, kernel }
  }
  return unsupportedOnHost('platform')
}

export async function stopSlot(vm) {
  if (isCodexVm(vm)) stopCodexKernel(vm.id)
  return slotHost(vm).stop(vm)
}

/** Destroy the slot container. Used only by explicit reset / delete. */
export async function destroySlot(vm) {
  return slotHost(vm).destroy(vm)
}

/** Reload guest worker so a new bind-mounted / virtiofs binary is picked up. Recreate only when the bound egress network moved; otherwise never docker rm. */
export async function reloadSlot(vm, projectRoot, opts = {}) {
  return slotHost(vm).reload(vm, projectRoot, opts)
}

export async function reloadSlotReady(vm, projectRoot, opts = {}) {
  const boot = await reloadSlot(vm, projectRoot, opts)
  if (!boot?.ok) return boot
  persistVmRuntime(projectRoot, vm.id, boot.runtime)
  const kernel = await ensureSlotInferenceRuntime(vm, projectRoot, opts)
  return kernel.ok ? { ...boot, engine: 'codex', kernel } : kernel
}

export async function ensureSlotInferenceRuntime(vm, projectRoot, opts = {}) {
  const routing = opts.routing || {}
  const eager = routing?.inference?.eager_start !== false
  if (isCodexVm(vm)) {
    if (!eager) return { ok: true, skipped: true, reason: 'eager_start_off', engine: 'codex' }
    const write = opts.ops?.writeCodexKernelConfig || writeCodexKernelConfig
    const start = opts.ops?.ensureCodexKernel || ensureCodexKernel
    const localExit = isLocalEgressProxy(vm?.proxy)
    // Local egress on this host is the deployment proxy (empty URL). A node
    // slot's local egress is the node's own route, reached through the
    // control-plane forwarder; an empty URL would leave from here instead.
    const proxyUrl = localExit && !vmNodeId(vm) ? '' : hostProxyUrlForVm(vm)
    write(projectRoot, vm, {
      proxyUrl,
      proxyRequired: !localExit || !!proxyUrl,
      routing,
    })
    const kernel = await start(slotExec(projectRoot, vm), { timeoutMs: opts.timeoutMs })
    if (!kernel?.ok) {
      return {
        ok: false,
        code: kernel?.reason || 'codex_kernel_start_failed',
        error: kernel?.error || kernel?.reason || 'Codex kernel failed to start',
        engine: 'codex',
        kernel,
      }
    }
    return { ok: true, engine: 'codex', kernel }
  }
  return unsupportedOnHost('platform')
}

export function slotExec(projectRoot, vm) {
  if (!projectRoot || !vm?.id) return null
  return {
    vmId: vm.id,
    accountId: vm.id,
    vm,
    vmPath: path.join(projectRoot, 'vms', `${vm.id}.json`),
    homeDir: path.join(projectRoot, 'vms', vm.id, 'cli-home'),
    timezone: vm.timezone || 'UTC',
    locale: vm.locale || 'en_US.UTF-8',
    kernel: vm.kernel || null,
  }
}

export async function switchSlotInferenceEngine() {
  return unsupportedOnHost('engine_switch')
}

export async function switchInheritedInferenceEngines() {
  return { ok: true, switched: [], skipped: [] }
}
