import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'

export const MAX_BYTES = 32 * 1024 * 1024
export const hash = value => createHash('sha256').update(value).digest('hex')
export function fault(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra })
}
export function defaultHome() {
  return process.env.POOL_CHAT_HOME || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'vm2api', 'pool-chat')
}
export function directory(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!fs.lstatSync(dir).isDirectory()) throw fault('unsafe_cache', 'Cache directory must not be a symlink.')
    fs.chmodSync(dir, 0o700)
  } catch (error) {
    if (error.code === 'unsafe_cache') throw error
    throw fault('cache_io', 'Cannot prepare private cache directory.')
  }
}
export function readJson(file, fallback) {
  let fd
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.size > MAX_BYTES) throw fault('invalid_cache', 'Cache file is invalid or too large.')
    return JSON.parse(fs.readFileSync(fd, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw fault('invalid_cache', 'Cannot read cache/configuration. Check file permissions and JSON; no request was sent.')
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}
/** Atomically replace a private JSON file. An existing symlink is never followed. */
export function writeJson(file, value) {
  const json = JSON.stringify(value) + '\n'
  if (Buffer.byteLength(json) > MAX_BYTES) throw fault('cache_limit', 'Conversation exceeds the local cache size limit. Use a new conversation ID.')
  const temporary = file + '.' + randomUUID() + '.tmp'
  let fd
  try {
    try { if (!fs.lstatSync(file).isFile()) throw fault('unsafe_cache', 'Refusing non-regular cache file.') } catch (error) { if (error.code !== 'ENOENT') throw error }
    fd = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(fd, json)
    fs.fsyncSync(fd)
    fs.closeSync(fd); fd = undefined
    fs.renameSync(temporary, file)
  } catch (error) {
    throw fault('cache_io', 'Cannot save cache/configuration atomically. Do not resend an uncertain request.')
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    try { fs.unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') { /* Best effort cleanup; original error takes precedence. */ } }
  }
}
export function validId(id) {
  if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 1024 || /[\x00-\x1f\x7f]/.test(id)) throw fault('invalid_input', 'conversation_id must be a nonempty string of at most 1024 bytes without control characters.')
  return id
}
export class ConversationStore {
  constructor(home, endpoint, apiKey) {
    this.home = path.resolve(home || defaultHome())
    this.scope = hash(JSON.stringify([endpoint, hash(apiKey)]))
    directory(this.home)
    const conversations = path.join(this.home, 'conversations')
    directory(conversations)
    this.dir = path.join(conversations, this.scope)
    directory(this.dir)
  }
  file(id) { return path.join(this.dir, hash(validId(id)) + '.json') }
  sessionId(id) { return hash(this.scope + ':' + validId(id)).slice(0, 32) }
  read(id) {
    const value = readJson(this.file(id), { schema: 1, conversation_id: id, turns: [], pending: null })
    if (value?.schema !== 1 || value.conversation_id !== id || !Array.isArray(value.turns) || !value.turns.every(turn => Array.isArray(turn?.input) && Array.isArray(turn?.output))) throw fault('invalid_cache', 'Conversation cache schema is invalid. No request was sent.')
    return value
  }
  write(id, value) { writeJson(this.file(id), value) }
  lock(id) {
    const file = this.file(id) + '.lock'
    let fd
    try {
      fd = fs.openSync(file, 'wx', 0o600)
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), started_at: new Date().toISOString() }))
    } catch (error) {
      if (fd !== undefined) { fs.closeSync(fd); fs.unlinkSync(file) }
      throw fault(error.code === 'EEXIST' ? 'conversation_busy' : 'cache_io', error.code === 'EEXIST' ? 'Conversation is locked by another process. Wait for it; after a crash inspect the lock owner before removing its lock.' : 'Cannot acquire conversation lock.')
    }
    fs.closeSync(fd)
    return () => { try { fs.unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw fault('cache_io', 'Cannot release conversation lock.') } }
  }
  list() {
    try {
      return fs.readdirSync(this.dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
        const state = readJson(path.join(this.dir, name))
        if (!state || typeof state.conversation_id !== 'string' || !Array.isArray(state.turns)) throw fault('invalid_cache', 'Invalid conversation cache.')
        return { conversation_id: state.conversation_id, turns: state.turns.length, pending: !!state.pending, updated_at: state.updated_at || null }
      })
    } catch (error) { throw fault('invalid_cache', 'Cannot list conversations. Check cache files and permissions.') }
  }
}
