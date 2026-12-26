/** Local read-only preview. No live profile, account secrets or host database. */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))
const port = Number(process.env.VMAPI_PREVIEW_PORT || 8790)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid preview port')
const dist = path.join(source, 'web/dist')
if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('Run npm run build:web first')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-vmapi-preview-'))
process.on('exit', () => {
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch (error) {
    console.warn('[preview] cleanup failed', { code: error.code })
  }
})
try {
  for (const dir of ['.runtime', 'vms', 'src/config', 'web']) fs.mkdirSync(path.join(root, dir), { recursive: true })
  for (const file of ['VERSION', 'CHANGELOG.md', 'src/config/routing.json']) {
    fs.copyFileSync(path.join(source, file), path.join(root, file))
  }
  fs.symlinkSync(dist, path.join(root, 'web/dist'), 'dir')
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), JSON.stringify({
    schema: 1, mode: 'standby', namespace: 'vmapi-preview', controller: 'host',
    account_runtime: 'docker', account_image: 'preview:disabled', port,
  }))
  for (const name of Object.keys(process.env)) {
    if (/^(KIN_|VM2API_|PUBLIC_|DOCKER_)/.test(name)) delete process.env[name]
  }
  const password = randomBytes(16).toString('base64url')
  Object.assign(process.env, {
    KIN_PROJECT_ROOT: root, KIN_DATA_DIR: path.join(root, 'data'), KIN_CAPTURES_DIR: path.join(root, 'captures'),
    KIN_API_KEY: randomBytes(32).toString('hex'), KIN_DB_SECRET: randomBytes(32).toString('hex'),
    KIN_ADMIN_PASSWORD: password, HOST: '127.0.0.1', PORT: String(port),
  })
  process.chdir(root)
  console.log(`Codex-VMapi · 只读预览 http://127.0.0.1:${port}/console\n用户名 admin\n临时密码 ${password}`)
  await import('../src/server.mjs')
} catch (error) {
  console.error('[preview] startup failed', { message: error.message })
  process.exit(1)
}
