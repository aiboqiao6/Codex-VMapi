import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { buildCodexAccountArgs, containerEnvironmentChanged, startCodexAccountContainer, manageCodexAccountContainer } from '../../src/lib/vm/codex-account-container.mjs'
import { readHostDeployment, assertHostController } from '../../src/lib/core/host-deployment.mjs'
import { writeCodexKernelConfig, ensureCodexKernel, codexKernelTracked } from '../../src/lib/transport/codex-kernel-supervisor.mjs'
import { ensureProxyEgress, stopEgressProcess } from '../../src/lib/vm/egress.mjs'
import { powerOnSlot } from '../../src/lib/vm/slot-recovery.mjs'
import { OFFICIAL_BRIDGE_FILES } from '../../src/lib/transport/codex-native-release.mjs'
import { bindVmProxy, getVm, persistVmTimezone } from '../../src/lib/vm/vm-registry.mjs'

const vm = () => ({ id: 'vm-01', family: 'codex', codex_backend: 'official_native', native_handoff_required: false, runtime: { type: 'docker' }, proxy: { id: 'px-a', host: '127.0.0.1', port: 21000 }, machine: { memory: '512m' } })
const profile = { schema: 1, namespace: 'vm2api-dev', mode: 'active', controller: 'host', account_runtime: 'docker', account_image: 'vm2api-codex-account:test' }

test('uncapped deployments omit Docker memory flags and replace old capped containers on their next start', (t) => {
  const root = fixture(t)
  const deployment = { ...profile, account_memory_unlimited: true }
  const account = { ...vm(), machine: { memory: '1g', docker_cpus: 2 } }
  const args = buildCodexAccountArgs(root, account, deployment)
  assert.equal(args.includes('--memory'), false)
  assert.equal(args.includes('--memory-swap'), false)
  assert.equal(args[args.indexOf('--cpus') + 1], '2')
  const old = { State: { Running: false }, HostConfig: { Memory: 1073741824, MemorySwap: 1073741824 } }
  assert.equal(containerEnvironmentChanged(old, account, root, deployment), true)
  assert.equal(containerEnvironmentChanged({ ...old, State: { Running: true } }, account, root, deployment), false)
  assert.equal(containerEnvironmentChanged(old, account, root, profile), false)
  assert.equal(containerEnvironmentChanged({ ...old, HostConfig: { Memory: 0, MemorySwap: 0 } }, account, root, deployment), false)
})
function fixture(t, mode = 'active') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-container-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), JSON.stringify({ ...profile, mode }))
  fs.mkdirSync(path.join(root, 'vms/vm-01/codex-native-home'), { recursive: true })
  fs.writeFileSync(path.join(root, 'vms/vm-01/codex-native-home/auth.json'), '{}')
  return root
}

test('native account command has one Codex entrypoint and no daemon, socket, host paths, or other account mounts', (t) => {
  const root = fixture(t)
  const args = buildCodexAccountArgs(root, vm(), profile)
  assert.ok(args.includes('vm2api-dev-01'))
  assert.ok(args.includes('vm2api.native.role=codex-account-v1'))
  assert.deepEqual(args.slice(-4), ['vm2api-codex-account:test', 'node', '/opt/codex-bridge/codex-native-server.mjs', '/run/kin/codex-kernel.json'])
  assert.equal(args.filter((x) => x === '--mount').length, 5)
  const mounts = args.filter((_, index) => args[index - 1] === '--mount')
  assert.ok(mounts.every((x) => x.includes('/vms/vm-01/') || x.includes('/usr/share/zoneinfo/')))
  assert.ok(mounts.some((x) => x.endsWith('dst=/etc/localtime,readonly')))
  assert.ok(mounts.some((x) => x.endsWith('dst=/etc/timezone,readonly')))
  assert.ok(!args.some((x) => /docker\.sock|--privileged|--pid=host|dockerd|sleep/.test(x)))
  assert.ok(args.includes('ALL'))
  assert.ok(args.includes('--read-only'))
  assert.equal(args[args.indexOf('--restart') + 1], 'no', 'Docker must not start clients outside the geography gate')
  assert.equal(args[args.indexOf('--user') + 1], '10001:987')
  assert.equal(args[args.indexOf('--pids-limit') + 1], '256')
  assert.ok(args.includes('/tmp:rw,noexec,nosuid,size=32m'))
  assert.ok(args.includes('LANG=en_US.UTF-8'))
  assert.ok(args.includes('8.8.8.8'))
  assert.ok(args.includes('use-vc'))
  assert.ok(mounts.some((x) => x.endsWith('/cli-home,dst=/home/kincli')))
})

test('browser policy mounts preserve image extensions and migrate only stopped official browsers', (t) => {
  const root = fixture(t)
  const base = path.join(root, 'vms/vm-01')
  for (const [binary, targets] of [
    ['chrome/chrome', ['/etc/opt/chrome/policies/managed/vm2api-network.json']],
    ['edge/msedge', ['/etc/opt/edge/policies/managed/vm2api-network.json']],
    ['standard/chrome', ['/etc/chromium/policies/managed/network.json']],
    ['firefox/firefox', ['/usr/lib/firefox-esr/distribution/policies.json', '/etc/firefox/policies/policies.json']],
  ]) {
    const account = { ...vm(), browser_environment: { schema: 1, binary: '/opt/browser/' + binary, image: 'sha256:' + 'a'.repeat(64) } }
    const args = buildCodexAccountArgs(root, account, profile)
    const source = path.join(root, 'deploy/browser-policies', binary.startsWith('firefox/') ? 'firefox.json' : 'network.json')
    assert.deepEqual(args.filter(arg => arg.includes('/browser-policies/')),
      targets.map(dst => 'type=bind,src=' + source + ',dst=' + dst + ',readonly'))
    const policy = { Source: source, Destination: targets[0], RW: false }
    const info = { State: { Running: false }, Config: { Env: args.filter((_, i) => args[i - 1] === '-e') },
      Mounts: [policy, { Destination: '/etc/localtime', Source: '/usr/share/zoneinfo/UTC', RW: false },
        { Destination: '/etc/timezone', Source: path.join(base, 'run/timezone'), RW: false }] }
    assert.equal(containerEnvironmentChanged(info, account, base), false)
    if (targets[0].endsWith('/vm2api-network.json')) {
      policy.Destination = targets[0].replace('vm2api-network.json', 'network.json')
      assert.equal(containerEnvironmentChanged(info, account, base), true)
      info.State.Running = true
      assert.equal(containerEnvironmentChanged(info, account, base), false)
    }
  }
})

test('an account keeps its original guest OS when selecting its Codex image', (t) => {
  const root = fixture(t)
  const args = buildCodexAccountArgs(root, { ...vm(), kernel: 'fedora-41' }, {
    ...profile, account_images: { 'fedora-41': 'vm2api-codex-account:fedora-41' },
  })
  assert.equal(args.at(-4), 'vm2api-codex-account:fedora-41')
})

test('malformed locale is rejected before any Docker command can start an account', (t) => {
  const root = fixture(t)
  for (const locale of ['en_US.UTF-8-extra', 'extra-C.UTF-8', 'en_US.UTF-8\nBAD', 'invalid'])
    assert.throws(() => buildCodexAccountArgs(root, { ...vm(), locale }, profile), /locale/)
})

test('the standard account bind keeps managed CONNECT capability without guessing it for other SOCKS proxies', (t) => {
  const root = fixture(t), account = vm()
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(account))
  bindVmProxy(root, account.id, { ...account.proxy, http_connect_supported: true })
  assert.equal(getVm(root, account.id).proxy.http_connect_supported, true)
  bindVmProxy(root, account.id, account.proxy)
  assert.equal(getVm(root, account.id).proxy.http_connect_supported, undefined)
})

test('account maintenance hold rejects the standard power-on path before proxy binding or geolocation', async (t) => {
  const root = fixture(t), account = vm()
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(account))
  fs.writeFileSync(path.join(root, '.runtime/account-network-hold.json'), '{"active":true}')
  const result = await powerOnSlot({ projectRoot: root, id: account.id,
    proxyPool: { ensureBoundToVm: () => assert.fail('must not bind during hold') },
    fillTimezone: () => assert.fail('must not detect during hold'),
    ops: { startSlotReady: () => assert.fail('must not start during hold') } })
  assert.equal(result.code, 'account_network_hold')
})

for (const reason of ['geo_lookup_failed', 'proxy_timezone_unknown', 'persist_failed']) {
  test(`failed startup geography blocks the client before boot (${reason})`, async (t) => {
    const root = fixture(t), account = { ...vm(), status: 'stopped', timezone: 'America/Los_Angeles', timezone_source: 'proxy_geo' }
    fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(account))
    let boots = 0
    const result = await powerOnSlot({ projectRoot: root, id: account.id,
      proxyPool: { ensureBoundToVm: () => account.proxy },
      fillTimezone: async () => ({ ok: false, reason }),
      ops: { startSlotReady: async () => { boots++; return { ok: true } } } })
    assert.equal(boots, 0)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'native_exit_geo_unverified')
    assert.equal(getVm(root, account.id).status, 'stopped')
  })
}

test('direct and reload container startup cannot bypass a failed geography check', async (t) => {
  const root = fixture(t), account = vm(), calls = []
  const result = await startCodexAccountContainer(account, root, {
    run: (args) => { calls.push(args); return { ok: false, stderr: 'No such container' } },
    verifyGeography: async () => ({ ok: false, code: 'native_exit_geo_unverified' }),
    writeConfig: () => assert.fail('must not publish config before geography succeeds'),
  })
  assert.equal(result.code, 'native_exit_geo_unverified')
  assert.deepEqual(calls.map((args) => args[1]), ['inspect'])
})

test('an exception during startup geolocation returns a blocked result without starting the client', async (t) => {
  const root = fixture(t), account = vm()
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(account))
  const result = await powerOnSlot({ projectRoot: root, id: account.id,
    proxyPool: { ensureBoundToVm: () => account.proxy },
    fillTimezone: async () => { throw new Error('private proxy details') },
    ops: { startSlotReady: () => assert.fail('client must not start') } })
  assert.equal(result.code, 'native_exit_geo_unverified')
  assert.doesNotMatch(JSON.stringify(result), /private proxy details/)
})

test('stopped legacy containers lose their automatic restart policy before they can start', async (t) => {
  const root = fixture(t), account = vm(), calls = []
  const info = { Id: 'a'.repeat(64), HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
    State: { Running: false }, Config: { Image: profile.account_image,
      Cmd: ['node', '/opt/codex-bridge/codex-native-server.mjs', '/run/kin/codex-kernel.json'],
      Labels: { 'vm2api.deployment': profile.namespace, 'vm2api.account': account.id, 'vm2api.native.role': 'codex-account-v1' } } }
  const config = path.join(root, 'vms/vm-01/run')
  fs.mkdirSync(config, { recursive: true }); fs.writeFileSync(path.join(config, 'codex-kernel.json'), '{}')
  const result = await startCodexAccountContainer(account, root, {
    verifyGeography: async () => ({ ok: true }),
    run: (args) => {
      calls.push(args)
      if (args[1] === 'inspect') return { ok: true, stdout: JSON.stringify([info]) }
      if (args[1] === 'update') return { ok: false }
      return { ok: true, stdout: '' }
    },
  })
  assert.equal(result.code, 'native_restart_policy_update_failed')
  assert.equal(calls.some((args) => ['start', 'run'].includes(args[1])), false)
  assert.deepEqual(calls.find((args) => args[1] === 'update'), ['docker', 'update', '--restart=no', 'vm2api-dev-01'])
})

test('manual timezone changes cannot make a running official process disagree with its record', (t) => {
  const root = fixture(t), account = { ...vm(), status: 'running', timezone: 'America/Los_Angeles' }
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(account))
  assert.throws(() => persistVmTimezone(root, account.id, 'Asia/Tokyo'), { code: 'timezone_requires_stopped_account', status: 409 })
  assert.equal(getVm(root, account.id).timezone, 'America/Los_Angeles')
})

test('standby and pending source handoff refuse startup before any Docker command', async (t) => {
  const root = fixture(t, 'standby')
  const run = () => { throw new Error('Docker must not be invoked') }
  assert.equal((await startCodexAccountContainer(vm(), root, { run })).code, 'deployment_standby')
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), JSON.stringify(profile))
  assert.equal((await startCodexAccountContainer({ ...vm(), native_handoff_required: true }, root, { run })).code, 'source_handoff_required')
})

test('active startup refuses to replace a container with a different deployment label', async (t) => {
  const root = fixture(t)
  const calls = []
  const run = (args) => {
    calls.push(args)
    return { ok: true, stdout: JSON.stringify([{ State: { Running: true }, Config: { Labels: { 'vm2api.deployment': 'other' } } }]) }
  }
  const result = await startCodexAccountContainer(vm(), root, { run })
  assert.equal(result.code, 'container_ownership_mismatch')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1], 'inspect')
})

test('reused native containers publish the original runtime.container field for recovery and watchdog lookup', async (t) => {
  const root = fixture(t)
  const account = vm()
  const info = { Id: 'owned-container', State: { Running: true, Pid: 123 }, Config: { Labels: {
    'vm2api.deployment': profile.namespace, 'vm2api.account': account.id, 'vm2api.native.role': 'codex-account-v1',
  } } }
  const run = () => ({ ok: true, stdout: JSON.stringify([info]) })
  const boot = await startCodexAccountContainer(account, root, { run })
  assert.equal(boot.ok, true)
  assert.equal(boot.runtime.container, 'vm2api-dev-01')
  assert.equal(boot.runtime.container_name, boot.runtime.container)
})

test('recovering a native account cannot turn on a manually disabled schedule or clear review isolation', async (t) => {
  const root = fixture(t)
  const account = { ...vm(), status: 'running', schedulable: false, schedule_manual: true,
    schedule_disabled_reason: 'awaiting_manual_review', account_health: { status: 'review_required' } }
  fs.writeFileSync(path.join(root, 'vms/vm-01.json'), JSON.stringify(account))
  fs.writeFileSync(path.join(root, 'vms/vm-01/codex-native-home/auth.json'), JSON.stringify({ tokens: {
    access_token: 'fake-access', refresh_token: 'fake-refresh', id_token: 'fake-id',
  } }))
  const boot = await powerOnSlot({ projectRoot: root, id: account.id,
    proxyPool: { ensureBoundToVm: () => account.proxy }, fillTimezone: async () => null,
    ops: { startSlotReady: async () => ({ ok: true, runtime: { type: 'docker', container: 'vm2api-dev-01' } }) },
  })
  assert.equal(boot.ok, true)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms/vm-01.json')))
  assert.equal(saved.schedulable, false)
  assert.equal(saved.schedule_disabled_reason, 'awaiting_manual_review')
  assert.equal(saved.account_health.status, 'review_required')
})

test('stop/delete cannot operate on a legacy or foreign container', async (t) => {
  fixture(t)
  const run = () => ({ ok: true, stdout: JSON.stringify([{ Config: { Labels: {} }, State: { Running: true } }]) })
  const account = { ...vm(), runtime: { container_name: 'kin-01', native_namespace: 'vm2api-dev' } }
  assert.equal((await manageCodexAccountContainer('stop', account, { run })).code, 'container_ownership_mismatch')
  assert.equal((await manageCodexAccountContainer('remove', account, { run })).code, 'container_ownership_mismatch')
})

test('slow Docker inspection on the default start path leaves the event loop available', async (t) => {
  const root = fixture(t)
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const info = { Id: 'a'.repeat(64), State: { Running: true }, Config: { Labels: {
    'vm2api.deployment': profile.namespace, 'vm2api.account': 'vm-01', 'vm2api.native.role': 'codex-account-v1',
  } } }
  fs.writeFileSync(path.join(bin, 'docker'),
    '#!' + process.execPath + '\nsetTimeout(() => console.log(' + JSON.stringify(JSON.stringify([info])) + '), 200)\n',
    { mode: 0o700 })
  t.mock.property(process, 'platform', 'linux')
  const previousPath = process.env.PATH
  process.env.PATH = bin + path.delimiter + previousPath
  t.after(() => { process.env.PATH = previousPath })
  let completed = false
  const boot = startCodexAccountContainer(vm(), root).finally(() => { completed = true })
  await delay(10)
  assert.equal(completed, false)
  assert.equal((await boot).action, 'already-running')
})

test('concurrent stops use a fresh state for the same account while other accounts remain independent', { timeout: 3000 }, async () => {
  const namespace = profile.namespace
  const account = (id) => ({ id, runtime: { native_namespace: namespace } })
  const first = account('vm-21')
  const other = account('vm-22')
  const firstName = namespace + '-21'
  const otherName = namespace + '-22'
  const running = new Map([[firstName, true], [otherName, true]])
  const stopped = []
  const entering = Promise.withResolvers()
  const release = Promise.withResolvers()
  const run = async (args) => {
    const name = args.at(-1)
    if (args[1] === 'inspect') return { ok: true, stdout: JSON.stringify([{
      Id: name, State: { Running: running.get(name) }, Config: { Labels: {
        'vm2api.deployment': namespace,
        'vm2api.account': 'vm-' + name.slice(-2),
        'vm2api.native.role': 'codex-account-v1',
      } },
    }]) }
    stopped.push(name)
    if (name === firstName) {
      entering.resolve()
      await release.promise
    }
    running.set(name, false)
    return { ok: true }
  }
  const slow = manageCodexAccountContainer('stop', first, { run })
  const repeated = manageCodexAccountContainer('stop', first, { run })
  try {
    await Promise.race([entering.promise, Promise.resolve(slow).then(() => assert.fail('expected the Docker stop to begin'))])
    assert.equal((await manageCodexAccountContainer('stop', other, { run })).action, 'stopped')
    assert.deepEqual(stopped, [firstName, otherName])
  } finally {
    release.resolve()
  }
  assert.equal((await slow).action, 'stopped')
  assert.equal((await repeated).action, 'already-stopped')
  assert.deepEqual(stopped, [firstName, otherName])
})

test('host profile fails closed and refuses a Docker control plane', (t) => {
  const root = fixture(t)
  assert.equal(readHostDeployment(root).controller, 'host')
  assert.throws(() => assertHostController({ ...profile }, { platform: 'linux', inContainer: true }), /outside Docker/)
  assert.throws(() => assertHostController({ ...profile }, { platform: 'darwin', inContainer: false }), /Linux Docker host/)
  assert.doesNotThrow(() => assertHostController({ ...profile, mode: 'standby' }, { platform: 'darwin', inContainer: false }))
  fs.writeFileSync(path.join(root, '.runtime/host-deployment.json'), '{}')
  assert.throws(() => readHostDeployment(root), /Invalid host deployment/)
})

test('container config and controller agree on IPC while keeping all Codex executable paths in-container', async (t) => {
  const root = fixture(t, 'standby')
  const account = vm()
  const written = writeCodexKernelConfig(root, account, { proxyUrl: 'socks5://u:p@127.0.0.1:21000', proxyRequired: true })
  const config = JSON.parse(fs.readFileSync(written.configPath))
  assert.equal(config.socket_path, '/run/kin/codex-kernel.sock')
  assert.equal(config.native_home, '/home/kincli/.codex')
  assert.equal(config.native_binary, '/opt/official-codex/bin/codex')
  assert.equal(config.proxy_url, 'socks5://u:p@host.docker.internal:21000')
  assert.equal(config.credential_path, '')
  assert.equal(config.user_agent, undefined)
  assert.equal(config.client_features, undefined)
  assert.equal(config.analytics, undefined)
  const managed = writeCodexKernelConfig(root, { ...account, proxy: { ...account.proxy, http_connect_supported: true } }, {
    proxyUrl: 'socks5h://u:p@127.0.0.1:21000', proxyRequired: true,
  })
  assert.equal(JSON.parse(fs.readFileSync(managed.configPath)).proxy_url, 'http://u:p@host.docker.internal:21000/')
  const ready = await ensureCodexKernel({ vm: account, vmId: account.id, projectRoot: root })
  assert.equal(ready.reason, 'deployment_standby')
  assert.equal(codexKernelTracked(account.id), false)
  // Explicit Codex proxying never creates/restarts the old shared bridge or iptables rules.
  assert.equal((await ensureProxyEgress(root, account.proxy)).mode, 'codex-explicit-proxy')
  assert.equal(stopEgressProcess(root, account.proxy.id).skipped, 'native_explicit_proxy')
})

test('running native clients keep an immutable startup config and require a stopped account for changes', (t) => {
  const root = fixture(t)
  const account = { ...vm(), status: 'running' }
  const paths = writeCodexKernelConfig(root, account, { proxyUrl: account.proxy.url || 'socks5://127.0.0.1:21000' })
  const before = fs.readFileSync(paths.configPath, 'utf8')
  const stamp = fs.statSync(paths.configPath).mtimeMs
  writeCodexKernelConfig(root, account, { proxyUrl: 'socks5://127.0.0.1:21000' })
  assert.equal(fs.statSync(paths.configPath).mtimeMs, stamp)
  assert.throws(() => writeCodexKernelConfig(root, account, { proxyUrl: 'socks5://127.0.0.1:29999' }), {
    code: 'native_backend_requires_stopped_account',
  })
  assert.equal(fs.readFileSync(paths.configPath, 'utf8'), before)
})

test('a staged Codex release is selected only at stopped startup and its content is verified', (t) => {
  const root = fixture(t)
  const account = { ...vm(), status: 'running' }
  const paths = writeCodexKernelConfig(root, account)
  const before = fs.readFileSync(paths.configPath, 'utf8')
  const bytes = Buffer.from('fake native executable for release selection')
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
  const relative = `.kin/official-codex/${sha256}/package/bin/codex`
  const binary = path.join(root, 'vms', account.id, 'cli-home', relative)
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(binary, bytes, { mode: 0o755 })
  fs.writeFileSync(path.join(root, '.runtime/native-client-release.json'), JSON.stringify({ schema: 2, id: sha256,
    sha256, package_files: { 'bin/codex': sha256 } }))
  writeCodexKernelConfig(root, account)
  assert.equal(fs.readFileSync(paths.configPath, 'utf8'), before)
  writeCodexKernelConfig(root, account, { allowRuntimeWrite: true })
  assert.equal(JSON.parse(fs.readFileSync(paths.configPath)).native_binary, `/home/kincli/${relative}`)
  fs.writeFileSync(binary, 'corrupt binary')
  assert.throws(() => writeCodexKernelConfig(root, { ...account, status: 'stopped' }), /checksum/)
})

test('stopped startup upgrades the bridge without deleting account state or interrupting a live container', async (t) => {
  const root = fixture(t)
  const account = { ...vm(), status: 'stopped' }
  const binary = Buffer.from('new native client')
  const sha256 = crypto.createHash('sha256').update(binary).digest('hex')
  const releaseDir = path.join(root, 'vms/vm-01/cli-home/.kin/official-codex', sha256)
  fs.mkdirSync(releaseDir, { recursive: true })
  fs.mkdirSync(path.join(releaseDir, 'package/bin'), { recursive: true })
  fs.writeFileSync(path.join(releaseDir, 'package/bin/codex'), binary, { mode: 0o755 })
  const bridgeFiles = {}
  for (const filename of OFFICIAL_BRIDGE_FILES) {
    fs.writeFileSync(path.join(releaseDir, filename), 'new bridge')
    bridgeFiles[filename] = crypto.createHash('sha256').update('new bridge').digest('hex')
  }
  fs.writeFileSync(path.join(root, '.runtime/native-client-release.json'), JSON.stringify({ schema: 2, id: sha256,
    sha256, package_files: { 'bin/codex': sha256 }, bridge_files: bridgeFiles }))
  let current = { Id: 'a'.repeat(64), State: { Running: true, Pid: 10 }, Config: { Labels: {
    'vm2api.deployment': profile.namespace, 'vm2api.account': account.id, 'vm2api.native.role': 'codex-account-v1',
  }, Cmd: ['node', '/opt/codex-bridge/codex-native-server.mjs', '/run/kin/codex-kernel.json'] } }
  const calls = []
  const run = (args) => {
    calls.push(args)
    if (args[1] === 'inspect') return { ok: true, stdout: JSON.stringify([current]) }
    if (args[1] === 'run') current = { ...current, Id: 'b'.repeat(64), State: { Running: true, Pid: 20 }, Config: {
      ...current.Config, Cmd: args.slice(-3),
    } }
    return { ok: true, stdout: '' }
  }
  const live = await startCodexAccountContainer(account, root, { run, writeConfig: writeCodexKernelConfig })
  assert.equal(live.action, 'already-running')
  assert.equal(calls.length, 1)
  current.State.Running = false
  // The unmodified CLI creates PATH helper symlinks under CODEX_HOME/tmp.
  fs.symlinkSync('/opt/official-codex/bin/codex', path.join(root, 'vms/vm-01/codex-native-home/official-helper'))
  const stopped = await startCodexAccountContainer(account, root, { run, writeConfig: writeCodexKernelConfig,
    verifyGeography: async () => ({ ok: true }) })
  assert.equal(stopped.ok, true)
  assert.ok(calls.some((args) => args[1] === 'rename'))
  const created = calls.find((args) => args[1] === 'run')
  assert.equal(created.at(-2), `/home/kincli/.kin/official-codex/${sha256}/codex-native-server.mjs`)
  assert.ok(!calls.some((args) => args[1] === 'rm' || args[1] === 'stop'))
  assert.equal(fs.lstatSync(path.join(root, 'vms/vm-01/codex-native-home/official-helper')).isSymbolicLink(), true)
})

test('stopped clients recreate an existing container when its process timezone or locale is stale', async (t) => {
  const root = fixture(t)
  const account = { ...vm(), status: 'stopped', timezone: 'Asia/Tokyo', locale: 'ja_JP.UTF-8' }
  const args = buildCodexAccountArgs(root, account, profile)
  const labels = { 'vm2api.deployment': profile.namespace, 'vm2api.account': account.id, 'vm2api.native.role': 'codex-account-v1' }
  let current = { Id: 'a'.repeat(64), State: { Running: false, Pid: 0 }, Config: { Labels: labels,
    Image: profile.account_image, Cmd: args.slice(-3), Env: ['TZ=America/Los_Angeles', 'LANG=en_US.UTF-8'] } }
  const calls = []
  const run = (cmd) => {
    calls.push(cmd)
    if (cmd[1] === 'inspect') return { ok: true, stdout: JSON.stringify([current]) }
    if (cmd[1] === 'run') current = { ...current, Id: 'b'.repeat(64), State: { Running: true, Pid: 42 } }
    return { ok: true, stdout: '' }
  }
  const result = await startCodexAccountContainer(account, root, { run, writeConfig: writeCodexKernelConfig,
    verifyGeography: async () => ({ ok: true }) })
  assert.equal(result.ok, true)
  assert.ok(calls.some((cmd) => cmd[1] === 'run'), 'docker start would preserve the stale process environment')
  assert.equal(calls.some((cmd) => cmd[1] === 'start'), false)
  const created = calls.find((cmd) => cmd[1] === 'run')
  assert.ok(created.includes('TZ=Asia/Tokyo'))
  assert.ok(created.includes('LANG=ja_JP.UTF-8'))
})
