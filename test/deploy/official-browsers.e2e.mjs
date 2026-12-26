/** Disposable image only. Empty HOME, no credentials, local HTTP targets only. */
import fs from 'node:fs'
import http from 'node:http'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'

if (process.env.VM2API_OFFICIAL_BROWSER_LAB !== '1') throw new Error('Disposable lab required')
const family = process.argv[2]
if (!['chrome', 'edge'].includes(family)) throw new Error('Choose chrome or edge')
const home = process.env.HOME
if (fs.existsSync(home + '/' + family + '-profile')) throw new Error('Refuse existing profile')
const binary = '/opt/browser/' + family + '/' + (family === 'chrome' ? 'chrome' : 'msedge')
const log = fs.openSync(home + '/' + family + '.log', 'a')
const children = []
const start = (command, args, env = process.env) => {
  const child = spawn(command, args, { env, stdio: ['ignore', log, log] })
  children.push(child)
  return child
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(check, timeout = 60000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try { const value = await check(); if (value) return value } catch (error) { last = error }
    await sleep(250)
  }
  throw last || new Error('Lab condition timed out')
}
start('Xvfb', [':99', '-screen', '0', '1440x900x24', '-nolisten', 'tcp'])
await waitFor(() => fs.existsSync('/tmp/.X11-unix/X99'))
start('fluxbox', ['-display', ':99'], { ...process.env, DISPLAY: ':99' })
const commands = JSON.parse(execFileSync('python3', ['-c',
  "import runpy,json,os; calls=[]; runpy.run_path('/opt/browser-tools/official-browser.py')['launch'](lambda name,args,env: calls.append({'name':name,'args':args,'env':env}), '" + binary + "',dict(os.environ,DISPLAY=':99')); print(json.dumps(calls))"
], { encoding: 'utf8' }))
for (const entry of commands.filter(entry => entry.name !== 'browser')) start(entry.args[0], entry.args.slice(1), entry.env)
const browserArgs = commands.find(entry => entry.name === 'browser')
await sleep(1000)
let child, sequence = 0, pending = new Map()
function launch() {
  let buffer = ''
  child = spawn(process.env.VM2API_LAB_EMULATOR || binary, [...(process.env.VM2API_LAB_EMULATOR ? [binary] : []),
    ...browserArgs.args.slice(1), '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    ...(process.env.VM2API_LAB_EXTRA_ARGS ? JSON.parse(process.env.VM2API_LAB_EXTRA_ARGS) : [])],
    { env: browserArgs.env, stdio: ['ignore', log, log, 'pipe', 'pipe'] })
  children.push(child)
  child.on('exit', (code, signal) => {
    for (const value of pending.values()) {
      clearTimeout(value.timer)
      value.reject(new Error('Browser exited while waiting for ' + value.method + ': ' + (signal || code)))
    }
    pending.clear()
  })
  child.stdio[4].setEncoding('utf8')
  child.stdio[4].on('data', chunk => {
    buffer += chunk
    for (;;) {
      const split = buffer.indexOf('\0'); if (split < 0) break
      const data = buffer.slice(0, split); buffer = buffer.slice(split + 1)
      if (!data) continue
      const message = JSON.parse(data), waiting = pending.get(message.id)
      if (waiting) {
        pending.delete(message.id); clearTimeout(waiting.timer)
        message.error ? waiting.reject(new Error(waiting.method + ': ' + message.error.message)) : waiting.resolve(message.result)
      }
    }
  })
  child.stdio[3].on('error', () => {})
}
function call(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return reject(new Error('Browser exited: ' + child.exitCode))
    const id = ++sequence
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)) }, 20000)
    pending.set(id, { resolve, reject, timer, method })
    child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0')
  })
}
async function evaluate(session, expression) {
  const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session)
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
  return result.result.value
}
async function page(url) {
  const { targetId } = await call('Target.createTarget', { url })
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true })
  await waitFor(() => evaluate(sessionId, "document.readyState === 'complete'" +
    (url.startsWith('http:') ? ' && location.href === ' + JSON.stringify(url) : '')))
  return sessionId
}
async function close() {
  const exited = new Promise(resolve => child.once('exit', resolve))
  await call('Browser.close')
  await Promise.race([exited, sleep(10000).then(() => { throw new Error('Browser did not close gracefully') })])
}
const site = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html')
  res.end('<!doctype html><title>Local persistence proof</title>Local lab only')
})
await new Promise(resolve => site.listen(18887, '127.0.0.1', resolve))
const watchdog = setTimeout(() => { console.error('Lab timeout'); process.exit(2) }, 180000)
try {
  launch()
  const version = await call('Browser.getVersion')
  console.log(JSON.stringify({ stage: 'launched', family, version }))
  const target = await waitFor(async () => {
    const { targetInfos } = await call('Target.getTargets')
    const found = targetInfos.find(target => target.type === 'service_worker' && target.url.includes('oboonakemofpalcgghocfoadofidjkkk'))
    return found
  })
  const { sessionId: extensionSession } = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  const extensionPage = await page('chrome://extensions/')
  const extensions = await waitFor(async () => {
    const installed = await evaluate(extensionPage,
      'new Promise(resolve => chrome.developerPrivate.getExtensionsInfo({includeDisabled:true,includeTerminated:true},resolve))')
    return ['oboonakemofpalcgghocfoadofidjkkk', 'ddkjiahejlhfcafbddmgiahcphecmpfh'].every(
      id => installed.some(entry => entry.id === id && entry.state === 'ENABLED')) && installed
  })
  const managed = await waitFor(async () => {
    const value = await evaluate(extensionSession, 'chrome.storage.managed.get(null)')
    return value.settings?.passkeys === true && value
  })
  assert.equal(managed.settings.passkeys, true)
  // Unencrypted key-exchange action confirms the extension can reach the local
  // KeePassXC process over native messaging, without creating a shared vault.
  const native = await evaluate(extensionSession, `new Promise(resolve => chrome.runtime.sendNativeMessage(
    'org.keepassxc.keepassxc_browser', {action:'change-public-keys',publicKey:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
    nonce:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))),clientID:'local-lab'},
    response => resolve({response,error:chrome.runtime.lastError?.message})))`)
  assert.ok(native.response?.publicKey, JSON.stringify(native))
  assert.equal(native.error, undefined)
  console.log(JSON.stringify({ stage: 'extensions', family, managed, native: 'key-exchange-ok',
    extensions: extensions.filter(entry => ['oboonakemofpalcgghocfoadofidjkkk', 'ddkjiahejlhfcafbddmgiahcphecmpfh'].includes(entry.id))
      .map(({id,name,version,state}) => ({id,name,version,state})) }))
  const first = await page('http://127.0.0.1:18887/first')
  await evaluate(first, "document.cookie='persist_probe=kept; Max-Age=86400; Path=/';localStorage.setItem('persist_probe','kept');true")
  await close()
  launch()
  await call('Browser.getVersion')
  const second = await page('http://127.0.0.1:18887/second')
  const retained = await evaluate(second, "({cookie:document.cookie,storage:localStorage.getItem('persist_probe')})")
  assert.ok(retained.cookie.includes('persist_probe=kept'))
  assert.equal(retained.storage, 'kept')
  await close()
  const history = JSON.parse(execFileSync('python3', ['-c',
    "import sqlite3,json; c=sqlite3.connect('" + home + '/' + family + "-profile/Default/History');print(json.dumps(c.execute(\"select url from urls where url like 'http://127.0.0.1:18887/%'\").fetchall()))"
  ], { encoding: 'utf8' }))
  assert.ok(history.some(row => row[0].endsWith('/first')))
  assert.ok(history.some(row => row[0].endsWith('/second')))
  assert.ok(children.find(process => process.spawnargs[0] === 'keepassxc').exitCode === null)
  console.log(JSON.stringify({ ok: true, family, retained, history, vault_still_running: true }))
} finally {
  clearTimeout(watchdog)
  for (const value of pending.values()) clearTimeout(value.timer)
  for (const process of children.reverse()) if (process.exitCode === null) process.kill('SIGTERM')
  site.closeAllConnections(); site.close(); fs.closeSync(log)
}
