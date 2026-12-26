/** Real official browser/device login against a fake issuer inside network=none Docker containers. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import { spawn, execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'

if (process.argv[2] === '--issuer') {
  const records = [],
    file = '/home/kincli/.codex/offline-requests.json'
  const jwt = (claims) =>
    [
      Buffer.from('{}').toString('base64url'),
      Buffer.from(JSON.stringify(claims)).toString('base64url'),
      'offline',
    ].join('.')
  const claims = {
    email: 'offline@invalid.test',
    exp: Math.floor(Date.now() / 1000) + 3600,
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'offline-account',
      chatgpt_user_id: 'offline-user',
      chatgpt_plan_type: 'plus',
    },
  }
  const server = https.createServer(
    { key: fs.readFileSync('/login-test/issuer.key'), cert: fs.readFileSync('/login-test/issuer.crt') },
    (req, res) => {
      let data = ''
      req.on('data', (chunk) => (data += chunk))
      req.on('end', () => {
        const parsed = req.headers['content-type']?.includes('application/json')
          ? JSON.parse(data || '{}')
          : Object.fromEntries(new URLSearchParams(data))
        records.push({ path: req.url, grant_type: parsed.grant_type || null })
        fs.writeFileSync(file, JSON.stringify(records))
        let response = {},
          status = 200
        if (req.url === '/api/accounts/deviceauth/usercode')
          response = { device_auth_id: 'offline-device', user_code: 'OFFLINE-CODE', interval: '1' }
        else if (req.url === '/api/accounts/deviceauth/token')
          response = {
            authorization_code: 'offline-code',
            code_verifier: 'v'.repeat(48),
            code_challenge: 'offline-challenge',
          }
        else if (req.url === '/oauth/token')
          response = parsed.grant_type?.includes('token-exchange')
            ? { access_token: 'offline-api-key' }
            : {
                id_token: jwt(claims),
                access_token: jwt(claims),
                refresh_token: 'offline-refresh',
                token_type: 'Bearer',
                expires_in: 3600,
              }
        else if (req.url === '/backend-api/wham/accounts/check')
          response = {
            accounts: [
              {
                id: 'offline-account',
                workspace_backend_origin: 'https://auth.openai.com',
                account_routing_override: 'NO_CONSTRAINT',
                plan_type: 'plus',
              },
            ],
            default_account_id: 'offline-account',
          }
        else status = 404
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(response))
      })
    },
  )
  server.listen(443, '127.0.0.1', () => {
    const child = spawn('/opt/official-login-codex/bin/codex', process.argv.slice(3), { stdio: 'inherit' })
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
    child.on('exit', (code) => server.close(() => process.exit(code || 0)))
  })
} else {
  const { CodexLoginManager } = await import('../../src/lib/oauth/codex-login.mjs')
  const { CodexAppServerRpc } = await import('../../src/lib/transport/codex-app-server-rpc.mjs')
  const { buildLoginContainerArgs } = await import('../../src/lib/transport/codex-login-runtime.mjs')
  const [officialPackage, image, output] = process.argv.slice(2)
  assert.ok(officialPackage && image && output, 'usage: official-login.mjs OFFICIAL_PACKAGE IMAGE OUTPUT')
  assert.equal(
    createHash('sha256')
      .update(fs.readFileSync(path.join(officialPackage, 'bin/codex')))
      .digest('hex'),
    '50b06603bdcdac39b714f5c3e68583c002b8ad8779ebfdaaf4932ff016b379c0',
  )
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'official-login-test-')),
    fixture = path.join(root, 'fixture')
  fs.mkdirSync(fixture)
  fs.copyFileSync(new URL(import.meta.url), path.join(fixture, 'official-login.mjs'))
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      path.join(fixture, 'ca.key'),
      '-out',
      path.join(fixture, 'ca.crt'),
      '-days',
      '1',
      '-subj',
      '/CN=Offline Login CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    ],
    { stdio: 'ignore' },
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      path.join(fixture, 'issuer.key'),
      '-out',
      path.join(fixture, 'issuer.csr'),
      '-subj',
      '/CN=auth.openai.com',
    ],
    { stdio: 'ignore' },
  )
  fs.writeFileSync(
    path.join(fixture, 'issuer.ext'),
    'subjectAltName=DNS:auth.openai.com\nbasicConstraints=critical,CA:FALSE\n',
  )
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      path.join(fixture, 'issuer.csr'),
      '-CA',
      path.join(fixture, 'ca.crt'),
      '-CAkey',
      path.join(fixture, 'ca.key'),
      '-CAcreateserial',
      '-out',
      path.join(fixture, 'issuer.crt'),
      '-days',
      '1',
      '-extfile',
      path.join(fixture, 'issuer.ext'),
    ],
    { stdio: 'ignore' },
  )
  fs.chmodSync(path.join(fixture, 'issuer.key'), 0o644)
  const home = path.join(root, 'vms/vm-01/codex-native-home')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'installation_id'), 'offline-installation')
  const vm = {
    id: 'vm-01',
    codex_backend: 'official_native',
    native_handoff_required: false,
    status: 'stopped',
    timezone: 'America/Los_Angeles',
    locale: 'en_US.UTF-8',
    kernel: 'ubuntu-24.04',
    proxy: { id: 'offline-only' },
    machine: { memory: '512m' },
    schedulable: false,
    schedule_manual: true,
  }
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(vm))
  const names = [],
    requests = [],
    callbackTraces = [],
    profile = { namespace: 'vm2api-login-test', account_image: image }
  const manager = new CodexLoginManager({
    root,
    createRuntime: async ({ id }) => {
      const stage = path.join(root, 'stage', id)
      fs.mkdirSync(path.join(stage, 'home/.codex'), { recursive: true })
      for (const dir of ['home', 'home/.codex']) fs.chownSync(path.join(stage, dir), 10001, 987)
      fs.writeFileSync(path.join(stage, 'timezone'), 'America/Los_Angeles\n')
      const name = `vm2api-login-test-01-login-${id}`
      names.push(name)
      const rpc = new CodexAppServerRpc({
        binary: '/opt/official-login-codex/bin/codex',
        home: '/home/kincli/.codex',
        cwd: '/home/kincli',
        spawn: (_binary, command, options) => {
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
          built.args[built.args.indexOf('--network') + 1] = 'none'
          const commandAt = built.args.indexOf('/opt/official-login-codex/bin/codex')
          built.args.splice(commandAt, 1, 'node', '/login-test/official-login.mjs', '--issuer')
          built.args.splice(
            commandAt - 1,
            0,
            '--add-host',
            'auth.openai.com:127.0.0.1',
            '--sysctl',
            'net.ipv4.ip_unprivileged_port_start=0',
            '--mount',
            `type=bind,src=${fixture},dst=/login-test,readonly`,
            '-e',
            'CODEX_APP_SERVER_LOGIN_ISSUER=https://auth.openai.com',
            '-e',
            'CODEX_CA_CERTIFICATE=/login-test/ca.crt',
          )
          built.args.push('-c', 'chatgpt_base_url="https://auth.openai.com/backend-api"')
          return spawn('docker', built.args, { stdio: options.stdio })
        },
      })
      return {
        rpc,
        authFile: path.join(stage, 'home/.codex/auth.json'),
        callback: async (url) => {
          const trace = execFileSync(
            'docker',
            [
              'exec',
              name,
              'node',
              '-e',
              `require('http').get(${JSON.stringify(url)},r=>{let b='';r.on('data',s=>b+=s);r.on('end',()=>{console.log(JSON.stringify({status:r.statusCode,body:b.slice(0,800)}));process.exit(0)})}).on('error',()=>process.exit(1))`,
            ],
            { timeout: 30000, encoding: 'utf8' },
          )
          callbackTraces.push(JSON.parse(trace))
        },
        stop: async () => {
          try {
            requests.push(JSON.parse(fs.readFileSync(path.join(stage, 'home/.codex/offline-requests.json'))))
          } catch {
            requests.push([])
          }
          rpc.stop()
          try {
            execFileSync('docker', ['stop', '--time', '1', name], { stdio: 'ignore', timeout: 10000 })
          } catch {}
        },
      }
    },
  })
  const results = {}
  try {
    for (const method of ['browser', 'device']) {
      const started = await manager.start('vm-01', method, 'offline-test')
      if (method === 'browser') {
        const auth = new URL(started.auth_url),
          callback = new URL(auth.searchParams.get('redirect_uri'))
        callback.searchParams.set('state', auth.searchParams.get('state'))
        callback.searchParams.set('code', 'offline-code')
        await manager.callback('vm-01', started.id, 'offline-test', callback.href)
      } else assert.equal(started.user_code, 'OFFLINE-CODE')
      let state
      for (let i = 0; i < 80; i++) {
        state = await manager.status('vm-01', started.id, 'offline-test')
        if (state.status !== 'pending' && state.status !== 'completing') break
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      assert.equal(state.status, 'completed', JSON.stringify(state))
      const auth = JSON.parse(fs.readFileSync(path.join(home, 'auth.json')))
      assert.equal(auth.tokens.refresh_token, 'offline-refresh')
      assert.equal(fs.readFileSync(path.join(home, 'installation_id'), 'utf8'), 'offline-installation')
      results[method] = { passed: true, status: state.status }
    }
    results.requests = requests
    results.isolation = 'network=none; fake issuer inside each login container'
    results.real_account_requests = 0
    fs.writeFileSync(output, JSON.stringify(results, null, 2) + '\n')
    console.log(JSON.stringify(results))
  } catch (e) {
    fs.writeFileSync(
      output,
      JSON.stringify({ ...results, requests, callbackTraces, failed: true, error: e.code || e.name }) + '\n',
    )
    throw e
  } finally {
    await manager.close()
    for (const name of names) {
      try {
        execFileSync('docker', ['stop', '--time', '1', name], { stdio: 'ignore', timeout: 5000 })
      } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
}
