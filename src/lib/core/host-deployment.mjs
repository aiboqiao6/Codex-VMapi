import fs from 'node:fs'
import path from 'node:path'

export function readHostDeployment(root = process.env.KIN_PROJECT_ROOT || process.cwd()) {
  const file = path.join(root, '.runtime', 'host-deployment.json')
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const config = JSON.parse(raw)
  if (config.schema !== 1 || config.controller !== 'host' || config.account_runtime !== 'docker' ||
      !['standby', 'active'].includes(config.mode) || !/^[a-z][a-z0-9-]{2,30}$/.test(config.namespace) ||
      typeof config.account_image !== 'string' || !/^[a-zA-Z0-9/_.:@-]+$/.test(config.account_image))
    throw new Error('Invalid host deployment configuration')
  return config
}

export const hostDeploymentStandby = (root) => readHostDeployment(root)?.mode === 'standby'

/** Active IPC and Docker bind paths must be on the Linux machine that owns the daemon. */
export function assertHostController(config, { platform = process.platform,
  inContainer = fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv') } = {}) {
  if (inContainer) throw new Error('The Codex-VMapi control plane must run outside Docker')
  if (config.mode === 'active' && platform !== 'linux')
    throw new Error('Launch the isolated Linux Docker host with start.command on macOS or start.cmd on Windows')
}
