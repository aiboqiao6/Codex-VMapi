import { SettingsRepo } from '../db/repos/settings-repo.mjs'
import { syncCodexCatalog } from './vm-test-chat.mjs'

export const CATALOG_SYNC_KEY = 'model_catalog_sync'
const UPSTREAM_EVERY_MS = 3600_000
const BOOT_DELAY_MS = 5_000
const HARD_DOWN = new Set(['stopped', 'dead', 'error', 'disabled'])
// Plan tiers see different model sets (Fable is Max-only); a few accounts cover the union.

export function readCatalogSync() {
  try {
    return new SettingsRepo().get(CATALOG_SYNC_KEY, null) || { codex: null }
  } catch {
    return { codex: null }
  }
}

function writeCatalogSync(platform, status) {
  const repo = new SettingsRepo()
  const cur = repo.get(CATALOG_SYNC_KEY, null) || { codex: null }
  repo.set(CATALOG_SYNC_KEY, { ...cur, [platform]: status })
  return status
}

function syncStatus(status, { added = [], error = null } = {}) {
  return { at: new Date().toISOString(), status, added, error }
}

/** Live ChatGPT Codex catalog → gpt_model_policy. Timers never rotate OAuth; the panel button may. */
export async function syncGptCatalog({ projectRoot, vmId = '', catalogClientVersion = 'auto', rotate = false } = {}) {
  const result = await syncCodexCatalog({ projectRoot, vmId, rotate, catalogClientVersion })
  if (!result.ok) {
    const skipped = result.error === 'no_codex_slot' || result.error === 'proxy_required'
    writeCatalogSync('codex', syncStatus(skipped ? 'skipped' : 'error', { error: result.error }))
    return result
  }
  writeCatalogSync('codex', syncStatus('ok', { added: result.added || [] }))
  return result
}

/**
 * @param {{ projectRoot: string, codexCatalogVersion?: () => string, log?: (event: object) => void }} opts
 */
export function createCatalogMonitor({ projectRoot, codexCatalogVersion = () => 'auto', log = () => {} } = {}) {
  const timers = []
  let running = false
  const guard = (name, fn) => async () => {
    try {
      const out = await fn()
      log({ event: 'catalog-sync', job: name, status: out?.status ?? (out?.ok === false ? 'error' : 'ok') })
    } catch (error) {
      log({ event: 'catalog-sync', job: name, status: 'error', error: String(error?.message || error) })
    }
  }
  const upstream = guard('upstream', async () => {
    return await syncGptCatalog({ projectRoot, catalogClientVersion: codexCatalogVersion() })
  })

  return {
    start() {
      if (running) return
      running = true
      const boot = setTimeout(() => {
        void upstream()
      }, BOOT_DELAY_MS)
      boot.unref?.()
      timers.push(boot)
      for (const [fn, ms] of [[upstream, UPSTREAM_EVERY_MS]]) {
        const t = setInterval(() => void fn(), ms)
        t.unref?.()
        timers.push(t)
      }
    },
    stop() {
      running = false
      for (const t of timers.splice(0)) {
        clearTimeout(t)
        clearInterval(t)
      }
    },
  }
}
