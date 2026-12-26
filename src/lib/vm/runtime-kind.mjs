export const RUNTIME_DOCKER = 'docker'
/** Only Docker is supported. Reject old VM records instead of silently changing their runtime. */
export function runtimeKind(vm = {}) {
  const value = vm?.runtime?.type || vm?.runtime_type || 'docker'
  if (value !== 'docker' && value !== 'local')
    throw Object.assign(new Error('虚拟机功能已移除，仅支持 Docker 账号'), { code: 'unsupported_runtime', status: 409 })
  return RUNTIME_DOCKER
}
