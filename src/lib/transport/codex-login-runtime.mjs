import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CodexAppServerRpc } from './codex-app-server-rpc.mjs'
import { assertAccountNetworkAllowed } from './account-network-hold.mjs'
import { containerProxyUrl } from './codex-kernel-supervisor.mjs'
import { nativeReleaseBinary } from './codex-native-release.mjs'
import { readHostDeployment } from '../core/host-deployment.mjs'
import { buildCodexAccountArgs, nativeAccountName, nativeAccountUid } from '../vm/codex-account-container.mjs'
import { verifyNativeAccountGeography } from '../vm/native-account-geography.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'

const run = promisify(execFile)
const fail = (message) => Object.assign(new Error(message), { code: 'codex_login_runtime_failed', status: 503 })

/** Reap only this deployment's login containers before accepting new sessions after a controller restart. */
export async function cleanupOrphanedCodexLogins(root) {
  const profile = readHostDeployment(root)
  if (!profile || profile.mode !== 'active' || process.platform !== 'linux') return
  const { stdout } = await run(
    'docker',
    [
      'ps',
      '-aq',
      '--filter',
      `label=vm2api.deployment=${profile.namespace}`,
      '--filter',
      'label=vm2api.native.role=codex-login-v1',
    ],
    { timeout: 10000, maxBuffer: 8192 },
  )
  for (const id of stdout.split(/\s+/).filter(Boolean)) {
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw fail('Invalid orphan login container')
    await run('docker', ['stop', '--time', '1', id], { timeout: 10000, maxBuffer: 4096 })
  }
  const directory = path.join(root, '.runtime/codex-logins')
  if (fs.existsSync(directory))
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }))
      if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name))
        fs.rmSync(path.join(directory, entry.name), { recursive: true, force: true })
}

/** Reuse the account OS/isolation, replacing both credential mounts with a private empty login home. */
export function buildLoginContainerArgs({ root, vm, profile, id, stage, officialPackage, command, env }) {
  if (!/^[a-f0-9-]{36}$/.test(id) || !path.isAbsolute(stage) || !path.isAbsolute(officialPackage))
    throw fail('Invalid login runtime')
  const name = `${nativeAccountName(vm, profile)}-login-${id}`
  const accountArgs = buildCodexAccountArgs(root, vm, profile)
  const source = accountArgs.slice(1, -4)
  const args = ['run', '--rm', '-i']
  for (let i = 1; i < source.length; i++) {
    const value = source[i]
    if (value === '-d') continue
    if (value === '--name') {
      args.push(value, name)
      i++
      continue
    }
    if (value === '--mount') {
      let mount = source[++i]
      if (mount.includes('dst=/run/kin')) continue
      if (mount.endsWith('dst=/home/kincli')) mount = `type=bind,src=${stage}/home,dst=/home/kincli`
      if (mount.endsWith('dst=/home/kincli/.codex')) continue
      if (mount.includes('dst=/etc/timezone')) mount = `type=bind,src=${stage}/timezone,dst=/etc/timezone,readonly`
      args.push('--mount', mount)
      continue
    }
    args.push(value === 'vm2api.native.role=codex-account-v1' ? 'vm2api.native.role=codex-login-v1' : value)
  }
  args.push('--mount', `type=bind,src=${officialPackage},dst=/opt/official-login-codex,readonly`)
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
    if (env[key] != null) args.push('-e', `${key}=${env[key]}`)
  args.push(accountArgs.at(-4), '/opt/official-login-codex/bin/codex', ...command)
  return { name, args }
}

// The callback remains inside the login container. No user URL is ever fetched by the gateway.
const CALLBACK = `
const http=require('node:http');let data='';
process.stdin.setEncoding('utf8');process.stdin.on('data',s=>{data+=s;if(data.length>16384)process.exit(2)});
process.stdin.on('end',()=>{let u;try{u=new URL(data)}catch{process.exit(2)}
if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!['1455','1457'].includes(u.port)||u.pathname!=='/auth/callback'||u.username||u.password)process.exit(2);
const req=http.get(u,{timeout:45000},res=>{res.resume();res.on('end',()=>process.exit(res.statusCode>=200&&res.statusCode<400?0:1))});
req.on('timeout',()=>{req.destroy();process.exit(1)});req.on('error',()=>process.exit(1));});`

async function forwardCallback(name, url) {
  await new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', name, 'node', '-e', CALLBACK], { stdio: ['pipe', 'ignore', 'ignore'] })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(fail('Login callback timed out'))
    }, 50000)
    child.once('error', () => {
      clearTimeout(timer)
      reject(fail('Login callback unavailable'))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(fail('Official callback rejected'))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(url)
  })
}

export async function createCodexLoginRuntime({ root, vm, id }) {
  assertAccountNetworkAllowed(root, vm.id)
  const profile = readHostDeployment(root)
  if (!profile || profile.mode !== 'active' || process.platform !== 'linux')
    throw fail('Official login requires the active Linux host')
  if (vm.browser_environment?.schema === 1) return createBrowserLoginRuntime({ root, vm, id })
  const name = `${nativeAccountName(vm, profile)}-login-${id}`
  try {
    const { stdout } = await run('docker', ['inspect', nativeAccountName(vm, profile)], {
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    })
    if (JSON.parse(stdout)[0]?.State?.Running) throw fail('Stop the account before login')
  } catch (e) {
    if (e.code === 'codex_login_runtime_failed' || !/No such (object|container)/i.test(String(e.stderr)))
      throw fail('Cannot confirm the account is stopped')
  }
  const geo = await verifyNativeAccountGeography(vm, root)
  if (!geo.ok) throw Object.assign(new Error(geo.error), geo)
  const binary = nativeReleaseBinary(root, vm, { allowRuntimeWrite: true })
  if (!binary.startsWith('/home/kincli/.kin/official-codex/')) throw fail('Verified official package required')
  const officialPackage = path.dirname(
    path.dirname(path.join(root, 'vms', vm.id, 'cli-home', binary.slice('/home/kincli/'.length))),
  )
  const stage = path.join(root, '.runtime/codex-logins', id)
  const home = path.join(stage, 'home/.codex')
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 })
    const installation = path.join(root, 'vms', vm.id, 'codex-native-home/installation_id')
    if (fs.existsSync(installation)) fs.copyFileSync(installation, path.join(home, 'installation_id'))
    fs.writeFileSync(path.join(stage, 'timezone'), `${vm.timezone}\n`, { mode: 0o644 })
    const { uid, gid } = nativeAccountUid(vm)
    for (const file of [
      path.join(stage, 'home'),
      home,
      ...(fs.existsSync(path.join(home, 'installation_id')) ? [path.join(home, 'installation_id')] : []),
    ])
      if (process.getuid?.() === 0) fs.chownSync(file, uid, gid)
    const boundProxy = hostProxyUrlForVm(vm)
    const proxy = containerProxyUrl(
      vm.proxy?.http_connect_supported ? boundProxy.replace(/^socks5h?:\/\//i, 'http://') : boundProxy,
    )
    const rpc = new CodexAppServerRpc({
      binary: '/opt/official-login-codex/bin/codex',
      home: '/home/kincli/.codex',
      cwd: '/home/kincli',
      proxy,
      spawn: (_binary, command, options) => {
        assertAccountNetworkAllowed(root, vm.id)
        const built = buildLoginContainerArgs({
          root,
          vm,
          profile,
          id,
          stage,
          officialPackage,
          command,
          env: options.env,
        })
        return spawn('docker', built.args, { stdio: options.stdio, env: process.env })
      },
    })
    let stopped = false
    return {
      rpc,
      authFile: path.join(home, 'auth.json'),
      callback: (url) => forwardCallback(name, url),
      async stop() {
        if (stopped) return
        stopped = true
        rpc.stop()
        try {
          await run('docker', ['stop', '--time', '1', name], { timeout: 10000, maxBuffer: 4096 })
        } catch (e) {
          if (!/No such (object|container)/i.test(String(e.stderr))) {
            try {
              await run('docker', ['kill', name], { timeout: 10000, maxBuffer: 4096 })
            } catch (last) {
              if (!/No such (object|container)/i.test(String(last.stderr))) throw fail('Login runtime cleanup failed')
            }
          }
        }
        fs.rmSync(stage, { recursive: true, force: true })
      },
    }
  } catch (cause) {
    fs.rmSync(stage, { recursive: true, force: true })
    throw cause
  }
}

/** A private credential stage and official process inside the already-prepared new account container. */
async function createBrowserLoginRuntime({ root, vm, id }) {
  const { inspectBrowserContainer, browserControl } = await import('../browser/docker-browser.mjs')
  const info = await inspectBrowserContainer(root, vm)
  if (!info.State?.Running || !(await browserControl(root, vm, 'status')).ready) throw fail('Prepare protected Docker environment before login')
  const binary = nativeReleaseBinary(root, vm, { allowRuntimeWrite: true })
  fs.mkdirSync(path.join(root, 'vms', vm.id, 'cli-home/.kin'), { recursive: true, mode: 0o755 })
  const home = path.join(root, 'vms', vm.id, 'cli-home/.kin/browser-logins', id)
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const { uid, gid } = nativeAccountUid(vm)
  if (process.getuid?.() === 0) {
    fs.chownSync(path.dirname(home), uid, gid)
    fs.chownSync(home, uid, gid)
  }
  const installation = path.join(root, 'vms', vm.id, 'codex-native-home/installation_id')
  if (fs.existsSync(installation)) {
    fs.copyFileSync(installation, path.join(home, 'installation_id'))
    if (process.getuid?.() === 0) fs.chownSync(path.join(home, 'installation_id'), uid, gid)
  }
  let child
  const rpc = new CodexAppServerRpc({ binary, home: '/home/kincli/.kin/browser-logins/' + id, cwd: '/home/kincli',
    spawn: (_binary, _command, options) => {
      child = spawn('docker', ['exec', '-i', info.Id, 'node', '/opt/browser-tools/browser-login-runner.mjs', id, binary],
        { stdio: options.stdio, env: process.env })
      return child
    } })
  return { rpc, authFile: path.join(home, 'auth.json'), callback: url => forwardCallback(info.Id, url),
    async stop() {
      child?.stdin.end()
      await new Promise(resolve => { if (!child || child.exitCode !== null) return resolve();
        const timer = setTimeout(resolve, 2500); child.once('exit', () => { clearTimeout(timer); resolve() }) })
      rpc.stop()
      await browserControl(root, vm, 'close')
      fs.rmSync(home, { recursive: true, force: true })
    } }
}
