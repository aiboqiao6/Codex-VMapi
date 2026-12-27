
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { nodeSession, remoteSlotDir, remoteSlotOwner, vmNodeId } from './placement.mjs'
import { EGRESS_BIN } from '../vm/egress.mjs'
import { openSftp, runRemote, shellQuote, writeRemoteFile } from './remote-fs.mjs'

export const SLOT_FILE_SETS = Object.freeze({
  run: ['run/kernel.json', 'run/worker.json', 'run/internal.token'],
  seed: [
    'machine-id',
  ],
  touch: ['run/telemetry.touch'],
})
const TOUCH_PUSH_MS = 30_000
const SLOT_BINARIES = Object.freeze(['kin-egress'])

function clusterBin(envKey, fallback) {
  const value = process.env[envKey]
  return value && String(value).trim() ? String(value).trim() : fallback
}

export function remoteSlotPath(rel) {
  return rel
}

const prepared = new WeakMap()
const REMOTE_FILE_MODE = 0o600

async function prepareRemoteDir(session, vm) {
  let done = prepared.get(session.client)
  if (!done) {
    done = new Set()
    prepared.set(session.client, done)
  }
  if (done.has(vm.id)) return
  const dir = remoteSlotDir(session.host, vm.id)
  const owner = remoteSlotOwner(session.host, vm)
  // Mount roots only: nothing here resolves through a path the guest can rewrite.
  const roots = [`${dir}/run`, `${dir}/cli-home`].map(shellQuote).join(' ')
  const binDir = shellQuote(`${dir}/slot-bin`)
  // Docker creates a missing bind source as root:root, which the slot uid cannot write.
  const chown =
    session.host.uid === 0 ? ` && chown ${owner.uid}:${owner.gid} ${shellQuote(dir)} ${roots} ${binDir}` : ''
  await runRemote(
    session.client,
    `umask 077 && mkdir -p ${roots} ${binDir} && chmod 700 ${shellQuote(dir)} ${roots} && chmod 755 ${binDir}${chown}`,
    { timeoutMs: 20_000 },
  )
  done.add(vm.id)
}

export function forgetRemoteDir(client, vmId) {
  prepared.get(client)?.delete(vmId)
}

function ownerFor(session, vm) {
  return session.host.uid === 0 ? remoteSlotOwner(session.host, vm) : null
}

/** Push the named sets (`run`, `seed`, `touch`). Missing local files are skipped. */
export async function pushSlotFiles(vm, slotDir, sets = ['run', 'seed'], session = null) {
  const s = session || (await nodeSession(vmNodeId(vm)))
  await prepareRemoteDir(s, vm)
  const sftp = await openSftp(s.client)
  const remote = remoteSlotDir(s.host, vm.id)
  const owner = ownerFor(s, vm)
  const pushed = []
  for (const rel of sets.flatMap((name) => SLOT_FILE_SETS[name] || [])) {
    const local = path.join(slotDir, rel)
    let data
    try {
      data = fs.readFileSync(local)
    } catch {
      continue
    }
    // Never mirror local modes: a drvfs / 0777 checkout would publish tokens world-readable on the node.
    await writeRemoteFile(sftp, `${remote}/${remoteSlotPath(rel)}`, data, { mode: REMOTE_FILE_MODE, owner })
    pushed.push(rel)
  }
  return { pushed }
}

/** Publish Go service payloads into the persistent per-slot mount. */
export async function pushSlotBinaries(vm, projectRoot, session = null) {
  const s = session || (await nodeSession(vmNodeId(vm)))
  await prepareRemoteDir(s, vm)
  const sftp = await openSftp(s.client)
  const remote = `${remoteSlotDir(s.host, vm.id)}/slot-bin`
  const owner = ownerFor(s, vm)
  const pushed = []
  const digest = crypto.createHash('sha256')
  for (const name of SLOT_BINARIES) {
    const defaultBin = path.join(projectRoot, 'bin', name)
    const local = clusterBin('KIN_CLUSTER_EGRESS_BIN', clusterBin('KIN_EGRESS_BIN', fs.existsSync(EGRESS_BIN) ? EGRESS_BIN : defaultBin))
    let data
    try {
      data = fs.readFileSync(local)
    } catch {
      continue
    }
    await writeRemoteFile(sftp, `${remote}/${name}`, data, { mode: 0o755, owner })
    digest.update(name).update(data)
    pushed.push(name)
  }
  return { pushed, digest: digest.digest('hex') }
}

const queues = new Map()

/** Fire-and-forget push, serialized per VM so a slow push never races the next one. */
export function queueSlotPush(vm, slotDir, sets, { logger = console } = {}) {
  const prev = queues.get(vm.id) || Promise.resolve()
  const next = prev
    .catch(() => {})
    .then(() => pushSlotFiles(vm, slotDir, sets))
    .catch((err) => {
      logger.warn(
        JSON.stringify({ event: 'remote_slot_push_failed', vm_id: vm.id, sets, error: String(err?.message || err) }),
      )
    })
    .finally(() => {
      if (queues.get(vm.id) === next) queues.delete(vm.id)
    })
  queues.set(vm.id, next)
  return next
}

const touchedAt = new Map()

/** Telemetry idle detection reads telemetry.touch in the slot; once per 30s is enough there. */
export function pushTelemetryTouch(vm, slotDir, now = Date.now()) {
  const last = touchedAt.get(vm.id) || 0
  if (now - last < TOUCH_PUSH_MS) return null
  touchedAt.set(vm.id, now)
  return queueSlotPush(vm, slotDir, ['touch'])
}

/** Delete the node-side slot tree (explicit delete / factory reset only). */
export async function removeRemoteSlotDir(vm, session) {
  const dir = remoteSlotDir(session.host, vm.id)
  await runRemote(session.client, `rm -rf ${shellQuote(dir)}`, { timeoutMs: 60_000 })
  forgetRemoteDir(session.client, vm.id)
}
