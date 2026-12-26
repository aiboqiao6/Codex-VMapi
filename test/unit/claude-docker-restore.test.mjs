import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { browserSelection } from '../../src/lib/browser/docker-browser.mjs'
import { writeKernelConfig } from '../../src/lib/transport/rust-kernel-supervisor.mjs'
import { resolveHopEngine } from '../../src/lib/transport/kernel-router.mjs'

test('Claude requires an explicitly capable immutable browser image; GPT images remain valid', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-images-'))
  try {
    fs.mkdirSync(path.join(root, '.runtime'))
    const image = { id: 'browser-test', arch: process.arch, network_policy: 2, image: 'sha256:' + 'a'.repeat(64), binary: '/opt/browser/standard/chrome', version: '1', name: 'Test' }
    const save = () => fs.writeFileSync(path.join(root, '.runtime/browser-images.json'), JSON.stringify({schema: 1, images: [image]}))
    save()
    assert.equal(browserSelection(root, {kernel: image.id}, 'openai').schema, 1)
    assert.throws(() => browserSelection(root, {kernel: image.id}, 'anthropic'), /Claude/)
    image.claude_runtime = 'original-cli-v1'; save()
    assert.equal(browserSelection(root, {kernel: image.id}, 'anthropic').claude_runtime, 'original-cli-v1')
  } finally { fs.rmSync(root, {recursive: true, force: true}) }
})

test('Docker Claude kernel uses its image runtime, shared store and local protected proxy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-kernel-'))
  try {
    const vm = {id: 'vm-91', platform: 'anthropic', family: 'claude', claude_backend: 'original_cli', browser_environment: {schema: 1}, timezone: 'Asia/Tokyo'}
    fs.mkdirSync(path.join(root, 'vms')); fs.writeFileSync(path.join(root, 'vms/vm-91.json'), JSON.stringify(vm))
    const result = writeKernelConfig(root, vm, {token: 'test-only-token', routing: {}})
    const config = JSON.parse(fs.readFileSync(result.configPath))
    assert.equal(config.claude_bin, '/opt/claude/cli-node')
    assert.equal(config.proxy_url, 'socks5h://127.0.0.1:18992')
    assert.equal(config.proxy_required, true)
    assert.equal(config.credential_path, '/home/kincli/.claude/credentials.json')
    assert.equal(config.timezone, 'Asia/Tokyo')
    assert.equal(resolveHopEngine(vm, {}, {binPath: ''}).blocked, undefined)
  } finally { fs.rmSync(root, {recursive: true, force: true}) }
})
