/** Explicit unsupported account labels take precedence over stale runtime flags. */
export const VM_KIND_CODEX = 'codex'
const labels = new Set(['openai', 'codex', 'gpt', 'chatgpt'])

export function normalizeVmKind(vm = {}) {
  const tags = [vm?.platform, vm?.family, vm?.kind, vm?.credential_kind]
    .map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean)
  const legacy = vm?.codex_kernel === true || vm?.inference_engine === 'codex' ||
    String(vm?.runtime?.codex_kernel ?? '') === '1'
  if (tags.length ? tags.every((tag) => labels.has(tag)) : legacy)
    return { platform: 'openai', family: 'codex', kind: VM_KIND_CODEX }
  return { platform: null, family: null, kind: null }
}

export function isCodexVm(vm) {
  return normalizeVmKind(vm).kind === VM_KIND_CODEX
}

export function stampVmKind(vm, input = vm) {
  const kind = normalizeVmKind(input)
  if (!kind.kind) throw Object.assign(new TypeError('Only Codex accounts are supported'), { code: 'unsupported_platform' })
  vm.platform = kind.platform
  vm.family = kind.family
  vm.codex_kernel = true
  if (!vm.codex || typeof vm.codex !== 'object') vm.codex = {}
  delete vm.claude
  return kind
}
