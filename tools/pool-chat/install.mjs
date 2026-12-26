#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'

const source = path.dirname(fileURLToPath(import.meta.url))
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const marker = '# vm2api pool-chat launcher'
function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true })
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Refusing symlink/non-directory: ' + dir)
}
function write(file, text, mode) {
  if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw new Error('Refusing non-regular file: ' + file)
  const temp = file + '.' + randomUUID() + '.tmp'
  try { fs.writeFileSync(temp, text, { flag: 'wx', mode }); fs.renameSync(temp, file) }
  finally { try { fs.unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error } }
}
/** Install immutable runtime files and skills. Never reads credentials or contacts a gateway. */
export function install({ prefix = path.join(os.homedir(), '.local'), dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex') } = {}) {
  const files = ['client.mjs', 'codex-client.mjs', 'store.mjs', 'cli.mjs', 'package.json', 'README.md']
  const digest = createHash('sha256')
  for (const file of files) digest.update(file).update(fs.readFileSync(path.join(source, file)))
  const version = digest.digest('hex').slice(0, 16)
  const runtime = path.resolve(prefix, 'share', 'vm2api', 'pool-chat', version)
  const bin = path.resolve(prefix, 'bin', 'pool-chat')
  ensure(path.dirname(bin))
  if (fs.existsSync(bin) && (!fs.lstatSync(bin).isFile() || !fs.readFileSync(bin, 'utf8').includes(marker))) throw new Error('Existing pool-chat command is not managed by this installer: ' + bin)
  const skillSource = path.join(source, 'skill', 'pool-chat')
  const skills = [path.resolve(dshHome, 'skills', 'pool-chat'), path.resolve(codexHome, 'skills', 'pool-chat')]
  // Preflight skill collisions before installing anything.
  for (const dir of skills) {
    if (fs.existsSync(dir)) {
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('Existing skill directory is a symlink: ' + dir)
      const existing = path.join(dir, 'SKILL.md')
      if (!fs.existsSync(existing) || !fs.readFileSync(existing, 'utf8').includes('<!-- vm2api-pool-chat -->')) throw new Error('Refusing to overwrite an unrelated pool-chat skill: ' + dir)
    }
  }
  ensure(runtime)
  for (const file of files) write(path.join(runtime, file), fs.readFileSync(path.join(source, file)), file === 'cli.mjs' ? 0o755 : 0o644)
  const launch = '#!/bin/sh\n' + marker + '\nexec ' + quote(process.execPath) + ' ' + quote(path.join(runtime, 'cli.mjs')) + ' "$@"\n'
  write(bin, launch, 0o755)
  for (const dir of skills) {
    ensure(dir); ensure(path.join(dir, 'agents')); ensure(path.join(dir, 'scripts'))
    write(path.join(dir, 'SKILL.md'), fs.readFileSync(path.join(skillSource, 'SKILL.md')), 0o644)
    write(path.join(dir, 'agents', 'openai.yaml'), fs.readFileSync(path.join(skillSource, 'agents', 'openai.yaml')), 0o644)
    write(path.join(dir, 'scripts', 'pool-chat'), '#!/bin/sh\n' + marker + '\nexec ' + quote(bin) + ' "$@"\n', 0o755)
  }
  return { ok: true, command: bin, runtime, skills }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {}, names = { '--prefix': 'prefix', '--dsh-home': 'dshHome', '--codex-home': 'codexHome' }
    const args = process.argv.slice(2)
    while (args.length) {
      const option = args.shift()
      if (!names[option] || !args.length || args[0].startsWith('--')) throw new Error('Usage: node install.mjs [--prefix DIR] [--dsh-home DIR] [--codex-home DIR]')
      options[names[option]] = args.shift()
    }
    process.stdout.write(JSON.stringify(install(options)) + '\n')
  } catch (error) { process.stderr.write(JSON.stringify({ ok: false, error: { code: 'install_failed', message: error.message } }) + '\n'); process.exitCode = 1 }
}
