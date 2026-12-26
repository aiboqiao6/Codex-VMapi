import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { nativeReleaseBinary, nativeReleaseBridge, OFFICIAL_BRIDGE_FILES } from '../../src/lib/transport/codex-native-release.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-release-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const hash = (v) => createHash('sha256').update(v).digest('hex')
  const release = { schema: 2, id: 'a'.repeat(64), sha256: hash('official'), package_files: { 'bin/codex': hash('official'), 'resources/helper': hash('helper') }, bridge_files: {} }
  const write = (p, data, mode = 0o644) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data, { mode }) }
  const source = path.join(root, 'bin/official-codex', release.sha256, 'package')
  write(path.join(source, 'bin/codex'), 'official', 0o755)
  write(path.join(source, 'resources/helper'), 'helper')
  for (const name of OFFICIAL_BRIDGE_FILES) { release.bridge_files[name] = hash(name); write(path.join(root, 'src/lib/transport', name), name) }
  write(path.join(root, '.runtime/native-client-release.json'), JSON.stringify(release))
  return { root, release, source, target: path.join(root, 'vms/vm-06/cli-home/.kin/official-codex', release.id) }
}

test('accounts created after deployment receive the complete verified release offline', (t) => {
  const { root, release, target } = fixture(t)
  const vm = { id: 'vm-06', status: 'stopped' }
  assert.equal(nativeReleaseBinary(root, vm), `/home/kincli/.kin/official-codex/${release.id}/package/bin/codex`)
  assert.equal(fs.readFileSync(path.join(target, 'package/resources/helper'), 'utf8'), 'helper')
  assert.equal(nativeReleaseBridge(root, vm), `/home/kincli/.kin/official-codex/${release.id}/codex-native-server.mjs`)
})

test('tampered shared resources never publish a new account release', (t) => {
  const { root, source, target } = fixture(t)
  fs.writeFileSync(path.join(source, 'resources/helper'), 'tampered')
  assert.throws(() => nativeReleaseBinary(root, { id: 'vm-06' }), /checksum/)
  assert.equal(fs.existsSync(target), false)
})

test('an existing damaged account release is rejected rather than silently replaced', (t) => {
  const { root, target } = fixture(t)
  fs.mkdirSync(path.join(target, 'package/bin'), { recursive: true })
  fs.writeFileSync(path.join(target, 'package/bin/codex'), 'tampered')
  assert.throws(() => nativeReleaseBinary(root, { id: 'vm-06' }), /checksum/)
  assert.equal(fs.readFileSync(path.join(target, 'package/bin/codex'), 'utf8'), 'tampered')
})

test('installation remains traversable with production service umask 0077', (t) => {
  const { root, target } = fixture(t)
  const previous = process.umask(0o077)
  try { nativeReleaseBinary(root, { id: 'vm-06' }) } finally { process.umask(previous) }
  for (const directory of [path.dirname(path.dirname(target)), path.dirname(target), target, path.join(target, 'package'), path.join(target, 'package/bin'), path.join(target, 'package/resources')])
    assert.equal(fs.statSync(directory).mode & 0o555, 0o555, directory)
})

test('browser starts install the verified adapter while live environments keep their loaded bridge', async t => {
  const { browserClientBridge } = await import('../../src/lib/browser/docker-browser.mjs')
  const { root, release, target } = fixture(t)
  const vm = { id: 'vm-06', codex_backend: 'official_native' }
  const legacy = '/opt/codex-bridge/codex-native-server.mjs'
  assert.equal(browserClientBridge(root, vm, { bridge: legacy }), legacy)
  assert.equal(fs.existsSync(target), false, 'checking a running environment must not install a new adapter')
  assert.equal(browserClientBridge(root, vm), `/home/kincli/.kin/official-codex/${release.id}/codex-native-server.mjs`)
  assert.equal(fs.readFileSync(path.join(target, 'codex-app-server-rpc.mjs'), 'utf8'), 'codex-app-server-rpc.mjs')
  assert.equal(fs.readFileSync(path.join(target, 'package/resources/helper'), 'utf8'), 'helper')
})
