import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  bpsAccountView,
  setBpsEnabled,
  bpsPaths,
  streamBpsKernel,
  ensureBpsRuntime,
  handleBpsRoute,
} from '../../src/lib/transport/bps-account.mjs'
import { proxyBindingHash } from '../../src/lib/browser/proxy-environment.mjs'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bps-account-'))
  const proxy = { id: 'px-test', scheme: 'socks5h', host: 'proxy.invalid', port: 1080 }
  const environment = {
    schema: 1,
    proxy_id: proxy.id,
    binding_hash: proxyBindingHash(proxy),
    timezone: 'UTC',
    region: 'US',
    locale: 'en_US.UTF-8',
  }
  const vm = {
    id: 'vm-99',
    platform: 'openai',
    family: 'codex',
    codex_backend: 'official_native',
    native_handoff_required: false,
    status: 'running',
    proxy,
    proxy_environment: environment,
    timezone: 'UTC',
    region: 'US',
    locale: 'en_US.UTF-8',
    browser_environment: { schema: 1, network_policy: 2 },
  }
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  fs.writeFileSync(path.join(root, 'vms/vm-99.json'), JSON.stringify(vm))
  return { root, vm, dispose: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('restrictive host umask cannot make BPS runtime directories inaccessible to the account uid', async () => {
  for (const previous of ['fresh', 'private-home', 'installed-0700']) {
    const f = fixture(),
      paths = bpsPaths(f.root, f.vm)
    fs.mkdirSync(paths.run, { recursive: true, mode: 0o700 })
    fs.writeFileSync(paths.token, 'a'.repeat(48), { mode: 0o600 })
    const home = path.join(paths.base, 'cli-home'),
      kin = path.join(home, '.kin')
    fs.mkdirSync(home, { mode: 0o700 })
    if (previous !== 'fresh') fs.mkdirSync(kin, { mode: 0o700 })
    const binary = path.join(f.root, 'fake-release')
    fs.writeFileSync(binary, 'fake offline release')
    const hash = crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex')
    const runtime = path.join(kin, 'bps'),
      version = path.join(runtime, hash)
    if (previous === 'installed-0700') fs.mkdirSync(version, { recursive: true, mode: 0o700 })
    let started = false
    const mask = process.umask(0o077)
    try {
      const result = await ensureBpsRuntime(
        { projectRoot: f.root, vm: f.vm },
        {
          inspect: async () => ({ Id: 'offline-container', State: { Running: true } }),
          control: async () => ({ ready: true }),
          release: () => ({ file: binary, hash }),
          rpc: async () => {
            if (!started) throw Object.assign(new Error('absent'), { code: 'ENOENT' })
            return { identity: JSON.parse(fs.readFileSync(paths.config)).identity }
          },
          spawn: () => {
            started = true
            return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
          },
        },
      )
      assert.equal(result.ok, true)
      for (const directory of [runtime, version])
        assert.equal(fs.statSync(directory).mode & 0o777, 0o755, previous + directory)
      assert.equal(fs.statSync(kin).mode & 0o777, previous === 'fresh' ? 0o755 : 0o700)
      for (const file of [home, paths.run, paths.token, paths.config])
        assert.equal(fs.statSync(file).mode & 0o077, 0, file)
    } finally {
      process.umask(mask)
      f.dispose()
    }
  }
})

test('BPS reuses 48-character Codex tokens and other header-safe tokens without rotation', async () => {
  for (const token of [
    crypto.randomBytes(24).toString('hex'),
    crypto.randomBytes(32).toString('hex'),
    crypto.randomBytes(32).toString('base64url'),
    crypto.randomUUID(),
  ]) {
    const f = fixture(),
      paths = bpsPaths(f.root, f.vm)
    fs.mkdirSync(paths.run, { recursive: true })
    const original = token + '\n'
    fs.writeFileSync(paths.token, original)
    let started = false
    try {
      const result = await ensureBpsRuntime(
        { projectRoot: f.root, vm: f.vm },
        {
          inspect: async () => ({ Id: 'fake-token-container', State: { Running: true } }),
          control: async () => ({ ready: true }),
          release: () => ({ hash: 'a'.repeat(64) }),
          materialize: () => '/home/kincli/fake-bps',
          rpc: async () => {
            if (!started) throw Object.assign(new Error('fixture socket absent'), { code: 'ENOENT' })
            return { identity: JSON.parse(fs.readFileSync(paths.config)).identity }
          },
          spawn: () => {
            started = true
            return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
          },
        },
      )
      assert.equal(result.ok, true, 'existing token length ' + token.length + ' must remain usable')
      assert.equal(JSON.parse(fs.readFileSync(paths.config)).internal_token, token)
      assert.equal(fs.readFileSync(paths.token, 'utf8'), original)
    } finally {
      f.dispose()
    }
  }
})

test('invalid internal tokens stop before runtime spawn and disclose no token', async () => {
  for (const token of ['', 'fake\r\ninjected-header: value', 'fake\u0000token', 'a'.repeat(4097)]) {
    const f = fixture(),
      paths = bpsPaths(f.root, f.vm)
    fs.mkdirSync(paths.run, { recursive: true })
    fs.writeFileSync(paths.token, token)
    try {
      const result = await ensureBpsRuntime(
        { projectRoot: f.root, vm: f.vm },
        {
          inspect: async () => ({ Id: 'fake-container', State: { Running: true } }),
          control: async () => ({ ready: true }),
          release: () => ({ hash: 'a'.repeat(64) }),
          spawn: () => assert.fail('invalid token must not spawn'),
        },
      )
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'bps_invalid_internal_token')
      assert.equal(result.message?.includes('injected-header'), false)
    } finally {
      f.dispose()
    }
  }
})

test('runner permission failure is actionable without disclosing its stderr', async () => {
  const f = fixture(),
    paths = bpsPaths(f.root, f.vm)
  fs.mkdirSync(paths.run, { recursive: true })
  fs.writeFileSync(paths.token, 'a'.repeat(48))
  try {
    const result = await ensureBpsRuntime(
      { projectRoot: f.root, vm: f.vm },
      {
        inspect: async () => ({ Id: 'fixture-only', State: { Running: true } }),
        control: async () => ({ ready: true }),
        release: () => ({ hash: 'b'.repeat(64) }),
        materialize: () => '/fake/bps',
        rpc: async () => {
          throw Object.assign(new Error('absent'), { code: 'ENOENT' })
        },
        spawn: () => {
          const child = Object.assign(new EventEmitter(), {
            exitCode: null,
            signalCode: null,
            stderr: new EventEmitter(),
          })
          setTimeout(() => {
            child.stderr.emit('data', Buffer.from('permission denied; fake-secret-must-not-appear'))
            child.exitCode = 126
          }, 0)
          return child
        },
      },
    )
    assert.equal(result.reason, 'bps_runtime_permission_denied')
    assert.match(result.message, /权限/)
    assert.equal(JSON.stringify(result).includes('fake-secret'), false)
  } finally {
    f.dispose()
  }
})

test('BPS login returns the precise safe readiness error instead of a generic environment hint', async () => {
  const f = fixture()
  try {
    fs.writeFileSync(path.join(f.root, 'vms/vm-99.json'), JSON.stringify({ ...f.vm, native_handoff_required: true }))
    let response
    await handleBpsRoute({ method: 'POST' }, {}, new URL('http://localhost/api/panel/vms/vm-99/bps/login/start'), {
      root: f.root,
      readBody: async () => ({}),
      json: (_res, status, body) => {
        response = { status, body }
      },
    })
    assert.equal(response.status, 503)
    assert.equal(response.body.error.code, 'unsupported_bps_account')
    assert.match(response.body.error.message, /BPS 需要/)
  } finally {
    f.dispose()
  }
})

test('runtime preparation uses the fenced account container and refuses symlink materialization', async () => {
  const f = fixture(),
    paths = bpsPaths(f.root, f.vm)
  fs.mkdirSync(paths.run, { recursive: true })
  fs.writeFileSync(paths.token, 'a'.repeat(64))
  const binary = path.join(f.root, 'fake-binary')
  fs.writeFileSync(binary, 'fake Linux runner fixture')
  const hash = crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex')
  let calls = 0,
    started = false
  const ops = {
    inspect: async () => ({ Id: 'container-fixture', State: { Running: true } }),
    control: async () => ({ ready: true }),
    release: () => ({ file: binary, hash }),
    rpc: async () => {
      if (!started) throw Object.assign(new Error('not running'), { code: 'ENOENT' })
      return { identity: JSON.parse(fs.readFileSync(paths.config)).identity }
    },
    spawn: (program, args) => {
      calls++
      started = true
      assert.equal(program, 'docker')
      assert.deepEqual(args.slice(0, 2), ['exec', '--user'])
      assert.equal(args[3], 'container-fixture')
      assert.equal(args.at(-1), '/run/kin/bps-gateway.json')
      return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
    },
  }
  try {
    const exec = { projectRoot: f.root, vm: f.vm }
    const result = await Promise.all([ensureBpsRuntime(exec, ops), ensureBpsRuntime(exec, ops)])
    assert.ok(result.every((x) => x.ok))
    assert.equal(calls, 1)
    const config = JSON.parse(fs.readFileSync(paths.config))
    assert.equal(config.proxy_url, 'http://127.0.0.1:18991')
    assert.equal(config.auth_path, '/home/kincli/.bps-local/oauth.json')
  } finally {
    f.dispose()
  }
  const unsafe = fixture(),
    unsafePaths = bpsPaths(unsafe.root, unsafe.vm)
  try {
    fs.mkdirSync(unsafePaths.run, { recursive: true })
    fs.writeFileSync(unsafePaths.token, 'b'.repeat(64))
    fs.mkdirSync(path.join(unsafe.root, 'outside'))
    fs.symlinkSync(path.join(unsafe.root, 'outside'), path.join(unsafePaths.base, 'cli-home'))
    const result = await ensureBpsRuntime(
      { projectRoot: unsafe.root, vm: unsafe.vm },
      {
        ...ops,
        rpc: async () => {
          throw Object.assign(new Error('absent'), { code: 'ENOENT' })
        },
        spawn: () => assert.fail('unsafe runtime must not start'),
      },
    )
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'bps_unsafe_path')
    assert.deepEqual(fs.readdirSync(path.join(unsafe.root, 'outside')), [])
  } finally {
    unsafe.dispose()
  }
})

test('BPS defaults off; enabling requires independent credentials; disabling never controls a runtime', async () => {
  const f = fixture()
  try {
    assert.equal(bpsAccountView(f.root, f.vm).enabled, false)
    assert.throws(() => setBpsEnabled(f.root, f.vm.id, { enabled: 'true' }), { code: 'invalid_bps_config' })
    assert.throws(() => setBpsEnabled(f.root, f.vm.id, { enabled: true }), { code: 'bps_credentials_missing' })
    const credential = bpsPaths(f.root, f.vm).credential
    fs.mkdirSync(path.dirname(credential), { recursive: true })
    fs.writeFileSync(
      credential,
      JSON.stringify({
        access_token: 'bps-independent-token',
        account_id: 'bps-account',
        expires_at: '2099-01-01T00:00:00Z',
      }),
    )
    assert.equal(setBpsEnabled(f.root, f.vm.id, { enabled: true }).enabled, true)
    assert.equal(setBpsEnabled(f.root, f.vm.id, { enabled: false }).enabled, false)
    const saved = JSON.parse(fs.readFileSync(path.join(f.root, 'vms/vm-99.json')))
    assert.equal(saved.status, 'running')
    assert.equal(saved.codex_backend, 'official_native')
    assert.equal(JSON.stringify(bpsAccountView(f.root, saved)).includes('bps-independent-token'), false)
  } finally {
    f.dispose()
  }
})

test('BPS requires a Responses completion; zero-token success works and partial/error usage never succeeds', async () => {
  const f = fixture()
  const paths = bpsPaths(f.root, f.vm)
  fs.mkdirSync(paths.run, { recursive: true })
  fs.writeFileSync(paths.token, 'fixture-internal')
  let events = []
  const server = http.createServer((req, res) => {
    assert.equal(req.headers['x-kin-internal-token'], 'fixture-internal')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of events) res.write('data: ' + JSON.stringify(event) + '\n\n')
    res.end()
  })
  await new Promise((resolve) => server.listen(paths.socket, resolve))
  try {
    const invoke = () =>
      streamBpsKernel({
        exec: { projectRoot: f.root, vm: f.vm, vmId: f.vm.id },
        body: { model: 'gpt-fixture', input: 'hi' },
        envelope: { body: { model: 'gpt-fixture', input: 'hi' } },
        onEvent: async () => {},
      })
    events = [
      {
        type: 'response.completed',
        response: { id: 'resp-zero', status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0 } },
      },
    ]
    let result = await invoke()
    assert.equal(result.ok, true)
    assert.equal(result.body.id, 'resp-zero')
    assert.equal(result.terminalState, 'verified')
    events = [
      { type: 'response.output_text.delta', delta: 'partial' },
      {
        type: 'response.failed',
        response: {
          status: 'failed',
          usage: { input_tokens: 5, output_tokens: 1 },
          error: { code: 'server_error', message: 'fixture failure' },
        },
      },
    ]
    result = await invoke()
    assert.equal(result.ok, false)
    assert.equal(result.body.error.code, 'server_error')
    events = [{ type: 'response.output_text.delta', delta: 'partial' }]
    result = await invoke()
    assert.equal(result.ok, false)
    assert.equal(result.terminalState, 'incomplete')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    f.dispose()
  }
})

test('BPS rejects stored continuation, hosted tools and inline images before starting any runtime', async () => {
  const f = fixture()
  try {
    for (const body of [
      { model: 'gpt-test', previous_response_id: 'resp-old', input: 'continue' },
      { model: 'gpt-test', input: 'search', tools: [{ type: 'web_search' }] },
      {
        model: 'gpt-test',
        input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }],
      },
    ]) {
      const result = await streamBpsKernel({ exec: { projectRoot: f.root, vm: f.vm, vmId: f.vm.id }, body })
      assert.equal(result.ok, false)
      assert.equal(result.status, 400)
      assert.equal(result.committed, false)
    }
  } finally {
    f.dispose()
  }
})
