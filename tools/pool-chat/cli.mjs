#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { PoolChatClient, normalizeEndpoint } from './client.mjs'
import { CodexPoolClient } from './codex-client.mjs'
import { defaultHome, directory, readJson, writeJson, fault } from './store.mjs'

const HELP = `pool-chat: native Codex tools and durable vm2api conversations (Node >=22)

Configure once:
  pool-chat configure --base-url http://127.0.0.1:8791/v1 --api-key-stdin
  Or set POOL_CHAT_BASE_URL and POOL_CHAT_API_KEY in the environment.
  Save workspace/permissions: pool-chat configure --cwd /absolute/project --sandbox workspace-write

Send (exactly one content source):
  pool-chat send --model MODEL --effort high --conversation-id ID --content TEXT
  pool-chat send --model MODEL --effort high --conversation-id ID --stdin
  pool-chat send --model MODEL --effort high --conversation-id ID --content-file FILE
  --text returns only assistant text; --stream returns JSONL events plus result.

Agent bridge:
  pool-chat serve
  Read JSONL {id?,model,effort,content,conversation_id,cwd?,sandbox?}; write {id?,ok,result|error}.
  Requests are processed sequentially. Invalid lines return an error and continue.

Inspect/recover:
  pool-chat history --conversation-id ID
  pool-chat list
  pool-chat recover --conversation-id ID --discard-pending

Common: --engine codex|chat --home DIR --base-url URL --timeout-ms 300000
Native tools (default): --cwd DIR --sandbox read-only|workspace-write|danger-full-access --codex-bin FILE
Permissions: read-only = inspect; workspace-write = edit workspace; danger-full-access = no sandbox.
Codex owns tools/history in a private CODEX_HOME. chat is text-only Responses API.
Effort: none, low, medium, high, xhigh, max, ultra, persistent. No automatic retries.
Configuration: POOL_CHAT_HOME, POOL_CHAT_BASE_URL, POOL_CHAT_API_KEY, POOL_CHAT_CWD, POOL_CHAT_SANDBOX.
send errors: JSON on stderr, nonzero exit. serve: one JSON reply per line.
`
const flags = new Set(['api-key-stdin', 'stdin', 'text', 'stream', 'discard-pending', 'help'])
const allowed = {
  configure: ['base-url', 'home', 'api-key-stdin'],
  send: ['model', 'effort', 'content', 'content-file', 'stdin', 'conversation-id', 'text', 'stream', 'timeout-ms', 'base-url', 'home'],
  serve: ['timeout-ms', 'base-url', 'home'],
  history: ['conversation-id', 'base-url', 'home'],
  list: ['base-url', 'home'],
  recover: ['conversation-id', 'discard-pending', 'base-url', 'home'],
}
const engineOptions = ['engine', 'cwd', 'sandbox', 'codex-bin']
for (const command of Object.keys(allowed)) allowed[command].push(...engineOptions)
function parse(args) {
  const command = args.shift() || 'help', options = {}
  if (['help', '--help', '-h'].includes(command)) return { command: 'help', options }
  if (!allowed[command]) throw fault('invalid_arguments', 'Unknown command. Run pool-chat --help.')
  while (args.length) {
    const name = args.shift()
    if (!name.startsWith('--') || (!allowed[command].includes(name.slice(2)) && name !== '--help')) throw fault('invalid_arguments', 'Unknown option. Run pool-chat --help.')
    const key = name.slice(2)
    if (Object.hasOwn(options, key)) throw fault('invalid_arguments', 'Duplicate option: ' + name)
    if (flags.has(key)) options[key] = true
    else {
      if (!args.length || args[0].startsWith('--')) throw fault('invalid_arguments', 'Missing value for ' + name)
      options[key] = args.shift()
    }
  }
  return { command: options.help ? 'help' : command, options }
}
async function stdinText(limit = 4 * 1024 * 1024) {
  let bytes = 0, chunks = []
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > limit) throw fault('invalid_input', 'stdin exceeds its size limit.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
const json = value => process.stdout.write(JSON.stringify(value) + '\n')
function errorJson(error) {
  return { ok: false, error: { code: typeof error.code === 'string' ? error.code : 'internal_error', message: error.code ? error.message : 'Unexpected CLI failure.', ...(error.status ? { status: error.status } : {}) } }
}
async function main() {
  const { command, options } = parse(process.argv.slice(2))
  if (command === 'help') { process.stdout.write(HELP); return }
  const home = path.resolve(options.home || defaultHome())
  directory(home)
  const configFile = path.join(home, 'config.json')
  const config = readJson(configFile, {})
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw fault('invalid_config', 'Invalid configuration object.')
  const baseUrl = options['base-url'] || process.env.POOL_CHAT_BASE_URL || config.base_url || 'http://127.0.0.1:8791/v1'
  const engine = options.engine || process.env.POOL_CHAT_ENGINE || config.engine || 'codex'
  if (!['codex', 'chat'].includes(engine)) throw fault('invalid_config', 'engine must be codex or chat.')
  const nativeOptions = { cwd: options.cwd ?? (process.env.POOL_CHAT_CWD || config.cwd || process.cwd()), sandbox: options.sandbox ?? (process.env.POOL_CHAT_SANDBOX || config.sandbox || 'workspace-write'), codexBin: options['codex-bin'] || process.env.POOL_CHAT_CODEX_BIN || config.codex_bin || 'codex' }
  if (command === 'configure') {
    const apiKey = options['api-key-stdin'] ? (await stdinText(16385)).trim() : process.env.POOL_CHAT_API_KEY || config.api_key
    // Constructor validation is shared by SDK and CLI. It makes no network calls.
    const Client = engine === 'codex' ? CodexPoolClient : PoolChatClient
    const validated = new Client({ home, baseUrl, apiKey, ...nativeOptions })
    writeJson(configFile, { schema: 1, base_url: normalizeEndpoint(baseUrl), api_key: apiKey, engine, sandbox: nativeOptions.sandbox, codex_bin: validated.codexBin || nativeOptions.codexBin, ...(options.cwd !== undefined || process.env.POOL_CHAT_CWD || config.cwd ? { cwd: validated.cwd || path.resolve(nativeOptions.cwd) } : {}) })
    json({ ok: true, configured: true, engine, base_url: normalizeEndpoint(baseUrl), ...(engine === 'codex' ? { cwd: validated.cwd, sandbox: validated.sandbox } : {}), config_file: configFile }); return
  }
  const apiKey = process.env.POOL_CHAT_API_KEY || config.api_key
  const Client = engine === 'codex' ? CodexPoolClient : PoolChatClient
  const client = new Client({ home, baseUrl, apiKey, ...nativeOptions, timeoutMs: options['timeout-ms'] === undefined ? 300000 : Number(options['timeout-ms']) })
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.once('SIGINT', abort); process.once('SIGTERM', abort)
  try {
    if (command === 'list') { json(await client.list()); return }
    if (command === 'history') { json(await client.history(options['conversation-id'])); return }
    if (command === 'recover') {
      if (!options['discard-pending']) throw fault('invalid_arguments', 'Recovery requires --discard-pending to acknowledge an uncertain remote outcome.')
      json(await client.recover(options['conversation-id'])); return
    }
    if (command === 'send') {
      if ([Object.hasOwn(options, 'content'), !!options.stdin, Object.hasOwn(options, 'content-file')].filter(Boolean).length !== 1) throw fault('invalid_arguments', 'Choose exactly one of --content, --stdin and --content-file.')
      if (options.text && options.stream) throw fault('invalid_arguments', '--text and --stream cannot be combined.')
      let content = options.content
      if (options.stdin) content = await stdinText()
      if (options['content-file']) {
        try {
          const info = fs.statSync(options['content-file'])
          if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error('invalid file')
          content = fs.readFileSync(options['content-file'], 'utf8')
        } catch { throw fault('invalid_input', 'Cannot read content file; it must be a regular text file of at most 4 MiB.') }
      }
      const result = await client.send({ model: options.model, effort: options.effort, content, conversationId: options['conversation-id'], signal: controller.signal, onEvent: options.stream ? event => json({ event }) : undefined })
      if (options.text) process.stdout.write(result.text + '\n')
      else json(options.stream ? { result } : result)
      return
    }
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    const close = () => { lines.close(); process.stdin.destroy() }
    controller.signal.addEventListener('abort', close, { once: true })
    try {
      for await (const line of lines) {
        if (controller.signal.aborted) break
        let value
        try {
          if (Buffer.byteLength(line) > 4 * 1024 * 1024) throw fault('invalid_input', 'JSONL request exceeds 4 MiB.')
          try { value = JSON.parse(line) } catch { throw fault('invalid_json', 'Each line must contain one JSON request object.') }
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('invalid_input', 'JSONL request must be an object.')
          if (value.id !== undefined && typeof value.id !== 'string' && typeof value.id !== 'number') throw fault('invalid_input', 'id must be a string or number.')
          if (engine !== 'codex' && (Object.hasOwn(value, 'cwd') || Object.hasOwn(value, 'sandbox'))) throw fault('invalid_input', 'cwd and sandbox apply only to the codex engine.')
          const result = await client.send({ model: value.model, effort: value.effort, content: value.content, conversationId: value.conversation_id, signal: controller.signal, ...(Object.hasOwn(value, 'cwd') ? { cwd: value.cwd } : {}), ...(Object.hasOwn(value, 'sandbox') ? { sandbox: value.sandbox } : {}) })
          json({ ...(value.id !== undefined ? { id: value.id } : {}), ok: true, result })
        } catch (error) {
          json({ ...(typeof value?.id === 'string' || typeof value?.id === 'number' ? { id: value.id } : {}), ...errorJson(error) })
        }
      }
    } finally { controller.signal.removeEventListener('abort', close); lines.close() }
  } finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort) }
}
try { await main() } catch (error) { process.stderr.write(JSON.stringify(errorJson(error)) + '\n'); process.exitCode = 1 }
