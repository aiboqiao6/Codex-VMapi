import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { fetchProxyCore } from '../../scripts/fetch-proxy-core.mjs'

test('proxy core download verifies SHA256 before replacing a binary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-proxy-core-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'mihomo')
  fs.writeFileSync(dest, 'existing')
  const archive = gzipSync(Buffer.from('verified-binary'))
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex')
  const manifest = { version: 'v-test', assets: { 'linux-arm64': { asset: 'mihomo.gz', sha256 } } }
  const fake = async () => new Response(archive)
  await assert.rejects(
    () =>
      fetchProxyCore({
        platform: 'linux-arm64',
        dest,
        manifest: { ...manifest, assets: { 'linux-arm64': { asset: 'mihomo.gz', sha256: 'bad' } } },
        fetchImpl: fake,
      }),
    /checksum/,
  )
  assert.equal(fs.readFileSync(dest, 'utf8'), 'existing')
  await fetchProxyCore({ platform: 'linux-arm64', dest, manifest, fetchImpl: fake })
  assert.equal(fs.readFileSync(dest, 'utf8'), 'verified-binary')
  assert.equal(fs.statSync(dest).mode & 0o777, 0o755)
})

test('unsupported platform and failed HTTP downloads do not create files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-proxy-core-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'mihomo')
  const manifest = { version: 'v-test', assets: { 'linux-arm64': { asset: 'mihomo.gz', sha256: 'unused' } } }
  await assert.rejects(() => fetchProxyCore({ platform: 'bad', dest, manifest }), /Unsupported/)
  await assert.rejects(
    () =>
      fetchProxyCore({
        platform: 'linux-arm64',
        dest,
        manifest,
        fetchImpl: async () => new Response('', { status: 404 }),
      }),
    /HTTP 404/,
  )
  assert.equal(fs.existsSync(dest), false)
})
