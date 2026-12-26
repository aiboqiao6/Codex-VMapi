/** Docker container command mapping. */
export function slotExecContainer(vm) {
  const configured = String(vm?.runtime?.container || '').trim()
  if (configured) return configured
  const id = String(vm?.id || vm?.vmId || '').trim()
  return id ? `kin-${id.replace(/^vm-/, '')}` : ''
}

function envPairs(env) {
  if (!env) return []
  if (Array.isArray(env)) return env.map((item) => String(item))
  return Object.entries(env).map(([key, value]) => `${key}=${value ?? ''}`)
}

function dockerFlags({ user, env, workdir, interactive, tty, detach }) {
  const flags = []
  if (interactive) flags.push('-i')
  if (tty) flags.push('-t')
  if (detach) flags.push('-d')
  if (user != null && user !== '') flags.push('-u', String(user))
  for (const pair of envPairs(env)) flags.push('-e', pair)
  if (workdir) flags.push('-w', String(workdir))
  return flags
}



/** docker CLI args after `docker` (starts with `exec`). */
export function slotExecArgv(vm, argv, opts = {}) {
  const cmd = Array.isArray(argv) ? argv : []
  const container = slotExecContainer(vm)
  
  return ['exec', ...dockerFlags(opts), container, ...cmd]
}

/** Docker Engine API command and user. */
export function slotExecCmd(vm, argv, opts = {}) {
  const cmd = Array.isArray(argv) ? argv : []
  
  return { Cmd: [...cmd], User: opts.user != null && opts.user !== '' ? String(opts.user) : '' }
}
