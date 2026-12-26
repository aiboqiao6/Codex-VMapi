import fs from 'node:fs'
import { spawn } from 'node:child_process'
const args = JSON.parse(fs.readFileSync('/run/kin/privacy-browser-args.json', 'utf8'))
const binary = args.shift()
const child = spawn(binary, [...args.filter(arg => !arg.startsWith('--user-data-dir=')),
  '--user-data-dir=/home/kincli/privacy-probe-' + Date.now(), '--headless=new', '--remote-debugging-pipe'],
{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
const pending = new Map()
let sequence = 1, buffer = ''
child.stdio[4].setEncoding('utf8')
child.stdio[4].on('data', chunk => {
  buffer += chunk
  for (;;) {
    const split = buffer.indexOf('\0'); if (split < 0) break
    const data = buffer.slice(0, split); buffer = buffer.slice(split + 1)
    if (!data) continue
    const message = JSON.parse(data), waiting = pending.get(message.id)
    if (waiting) { pending.delete(message.id); clearTimeout(waiting.timer); message.error ? waiting.reject(new Error(message.error.message)) : waiting.resolve(message.result) }
  }
})
function call(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = sequence++, timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)) }, 15000)
    pending.set(id, { resolve, reject, timer }); child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0')
  })
}
const watchdog = setTimeout(() => { child.kill('SIGKILL'); process.exit(2) }, 45000)
try {
  const version = await call('Browser.getVersion')
  const target = await call('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  const expression = '(' + (async function (gateway) {
    const env = { language: navigator.language, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    await fetch('http://browser-dns-proof.invalid/', { mode: 'no-cors' })
    const candidates = await new Promise(async resolve => {
      const values = [], pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:' + (gateway.includes(':') ? '[' + gateway + ']' : gateway) + ':19302' }] })
      const timer = setTimeout(() => { pc.close(); resolve(values) }, 4000)
      pc.onicecandidate = event => { if (event.candidate) values.push(event.candidate.candidate); else { clearTimeout(timer); pc.close(); resolve(values) } }
      pc.createDataChannel('privacy-check')
      await pc.setLocalDescription(await pc.createOffer())
    })
    return { env, candidates }
  }).toString() + ')(' + JSON.stringify(process.argv[2]) + ')'
  const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
  console.log(JSON.stringify({ product: version.product, ...result.result.value }))
} finally {
  clearTimeout(watchdog); child.kill('SIGTERM')
  for (const value of pending.values()) clearTimeout(value.timer)
}
