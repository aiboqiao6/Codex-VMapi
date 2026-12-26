/** Codex-VMapi host release metadata. */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const MODULE_PROJECT = fileURLToPath(new URL('../../../', import.meta.url))
const execFileAsync = promisify(execFile)

export function projectRoot(explicit) {
  return explicit || process.env.KIN_PROJECT_ROOT || process.env.VM2API_HOST_ROOT || MODULE_PROJECT
}

export function readLocalVersion(root = projectRoot()) {
  const candidates = [
    path.join(root, 'VERSION'),
    path.join(MODULE_PROJECT, 'VERSION'),
    path.join(root, 'package.json'),
    path.join(MODULE_PROJECT, 'package.json'),
  ]
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue
      const raw = fs.readFileSync(file, 'utf8')
      if (file.endsWith('package.json')) {
        const ver = JSON.parse(raw).version
        if (ver) return normalizeVersion(ver) || '0.0.0'
        continue
      }
      const ver = normalizeVersion(raw.trim())
      if (ver) return ver
    } catch {
      // try next
    }
  }
  return '0.0.0'
}

function normalizeVersion(value) {
  return typeof value === 'string' ? /^v?(\d+\.\d+\.\d+)$/.exec(value)?.[1] || '' : ''
}

function bulletsOf(body) {
  return String(body || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim())
}

function firstParagraph(body) {
  const block = String(body || '')
    .split(/\n\s*\n/)[0]
    ?.trim()
  if (!block) return ''
  if (block.startsWith('- ')) return ''
  return block
    .split('\n')
    .filter((line) => !line.trim().startsWith('- '))
    .join('\n')
    .trim()
}

export function parseChangelog(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n')
  const parts = text.split(/^## /m).slice(1)
  const entries = []
  for (const part of parts) {
    const nl = part.indexOf('\n')
    const heading = (nl === -1 ? part : part.slice(0, nl)).trim()
    const body = (nl === -1 ? '' : part.slice(nl + 1)).trim()
    if (/^unreleased$/i.test(heading)) {
      entries.push({
        version: 'unreleased',
        tag: null,
        date: null,
        heading,
        title: firstParagraph(body),
        body,
        bullets: bulletsOf(body),
        needs_wrap_cli_sync: /wrap-cli\/sync/i.test(body),
      })
      continue
    }
    const m = heading.match(/^v?(\d+\.\d+\.\d+)\s*[—–-]\s*(\d{4}-\d{2}-\d{2})?/)
    if (!m) continue
    entries.push({
      version: m[1],
      tag: `v${m[1]}`,
      date: m[2] || null,
      heading,
      title: firstParagraph(body),
      body,
      bullets: bulletsOf(body),
      needs_wrap_cli_sync: /wrap-cli\/sync/i.test(body),
    })
  }
  return entries
}

export function loadChangelog(root = projectRoot()) {
  const candidates = [path.join(root, 'CHANGELOG.md'), path.join(MODULE_PROJECT, 'CHANGELOG.md')]
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue
      return parseChangelog(fs.readFileSync(file, 'utf8'))
    } catch {
      // try next
    }
  }
  return []
}

const pending = new Map()

async function runUpdater(root, current, args) {
  const script = path.join(root, 'scripts/host/online-update.py')
  const { stdout } = await execFileAsync('python3', [script, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK },
    timeout: args[0] === '--check' ? 25000 : 210000,
    maxBuffer: 16384,
  })
  const status = JSON.parse(stdout)
  if (!normalizeVersion(status?.installed)) throw new Error('Invalid update status')
  return { ...status, current, restart_required: status.installed !== current }
}

export async function buildUpdateStatus({ projectRoot: root, currentVersion: current }) {
  const installed = readLocalVersion(root)
  const local = { current, installed, restart_required: installed !== current, update_available: false }
  if (!fs.existsSync(path.join(root, '.runtime/update-repo'))) return { ...local, check_status: 'disabled' }
  if (!pending.has(root)) {
    const operation = runUpdater(root, current, ['--check']).catch((err) => {
      console.warn('[update] check failed', { code: err.code, signal: err.signal })
      return { ...local, check_status: 'failed' }
    }).finally(() => pending.delete(root))
    pending.set(root, operation)
  }
  return pending.get(root)
}

export async function startHostUpgrade({ projectRoot: root, currentVersion, version, revision, confirm }) {
  if (!confirm || !normalizeVersion(version) || typeof revision !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision)) {
    return { status: 400, error: { code: 'confirmation_required', message: '请检查并确认要安装的版本。' } }
  }
  if (pending.has(root) || readLocalVersion(root) !== currentVersion) {
    return { status: 409, error: { code: 'update_busy', message: '请等待更新任务完成或重启已更新的网关。' } }
  }
  const operation = runUpdater(root, currentVersion, ['--install', version, revision])
  pending.set(root, operation)
  try {
    return { status: 200, data: await operation }
  } catch (err) {
    console.warn('[update] install failed', { code: err.code, signal: err.signal })
    return { status: 502, error: { code: 'update_failed', message: '安装失败，请重新检查版本、仓库访问权限与依赖。' } }
  } finally {
    pending.delete(root)
  }
}
