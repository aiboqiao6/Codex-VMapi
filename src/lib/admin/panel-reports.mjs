/** Run SQLite reporting reads outside the gateway's request and WebSocket loop. */
import { DatabaseSync } from 'node:sqlite'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { getDb, getDbPath } from '../db/database.mjs'
import { StatisticsRepo } from '../db/repos/statistics-repo.mjs'
import { UsageLogsView } from '../db/repos/usage-logs-view.mjs'

function read(db, report, options) {
  switch (report) {
    case 'chart': return new StatisticsRepo(db).statistics(options)
    case 'leaderboard': return new StatisticsRepo(db).leaderboard(options)
    case 'overview': return new UsageLogsView(db).overview(options)
    case 'activeSessions': return new UsageLogsView(db).activeSessions(options)
    default: throw new Error('Unknown panel report')
  }
}

if (workerData?.panelReports === true && parentPort) {
  parentPort.on('message', ({ key, dbPath, report, options }) => {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      let data
      try {
        db.exec('PRAGMA busy_timeout = 1000; BEGIN')
        data = read(db, report, options)
        db.exec('COMMIT')
      } finally {
        db.close()
      }
      parentPort.postMessage({ key, data })
    } catch (error) {
      parentPort.postMessage({ key, error: { message: error.message, code: error.code } })
    }
  })
}

let worker
const pending = new Map()

function startWorker() {
  const thread = new Worker(new URL(import.meta.url), { workerData: { panelReports: true } })
  function failed(error) {
    if (worker !== thread) return
    worker = undefined
    for (const job of pending.values()) job.reject(error)
    pending.clear()
  }
  thread.on('error', failed)
  thread.on('exit', (code) => failed(new Error('Panel reporting worker exited with code ' + code)))
  thread.on('message', ({ key, data, error }) => {
    const job = pending.get(key)
    pending.delete(key)
    if (pending.size === 0) thread.unref()
    if (error) job?.reject(Object.assign(new Error(error.message), { code: error.code }))
    else job?.resolve(data)
  })
  return thread
}

export function readPanelReport(report, options) {
  const dbPath = getDbPath()
  if (!dbPath || dbPath === ':memory:') return read(getDb(), report, options)
  const key = JSON.stringify([dbPath, report, options])
  const existing = pending.get(key)
  if (existing) return existing.promise

  worker ??= startWorker()
  const job = Promise.withResolvers()
  worker.ref()
  pending.set(key, job)
  try {
    worker.postMessage({ key, dbPath, report, options })
  } catch (error) {
    pending.delete(key)
    if (pending.size === 0) worker.unref()
    job.reject(error)
  }
  return job.promise
}

/** Restore waits for existing read transactions before replacing the database and its WAL. */
export async function drainPanelReports() {
  await Promise.allSettled([...pending.values()].map(({ promise }) => promise))
}
