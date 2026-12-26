#!/usr/bin/env node
/** Download the independent YAML protocol core; never start or reload a service. */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { parseArgs } from 'node:util'

const root = path.resolve(import.meta.dirname, '..')
const pinned = JSON.parse(fs.readFileSync(path.join(root, 'deploy/proxy-core.json'), 'utf8'))

export async function fetchProxyCore({ platform, dest, manifest = pinned, fetchImpl = fetch }) {
  const asset = manifest.assets[platform]
  if (!asset) throw new Error(`Unsupported proxy core platform: ${platform}`)
  const url = `https://github.com/MetaCubeX/mihomo/releases/download/${manifest.version}/${asset.asset}`
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(15 * 60 * 1000) })
  if (!response.ok) throw new Error(`Proxy core download: HTTP ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (archive.length > 64 * 1024 * 1024 || crypto.createHash('sha256').update(archive).digest('hex') !== asset.sha256) {
    throw new Error('Proxy core checksum mismatch; existing binary was not modified')
  }
  const binary = gunzipSync(archive, { maxOutputLength: 128 * 1024 * 1024 })
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const temporary = `${dest}.${crypto.randomBytes(4).toString('hex')}.download`
  try {
    fs.writeFileSync(temporary, binary, { mode: 0o755, flag: 'wx' })
    fs.renameSync(temporary, dest)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
  return { version: manifest.version, platform, dest }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { platform: { type: 'string' }, dest: { type: 'string' } } })
  try {
    const result = await fetchProxyCore({
      platform: values.platform || `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`,
      dest: path.resolve(values.dest || path.join(root, 'bin/mihomo')),
    })
    console.log(`Independent proxy core ${result.version} (${result.platform}): ${result.dest}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
