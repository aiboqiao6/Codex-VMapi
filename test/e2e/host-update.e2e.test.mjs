import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { api, REPO_ROOT, startGateway } from '../harness.mjs'

test('admin installs a pinned private release and keeps serving the boot version', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vmapi-e2e-'))
  t.after(() => fs.rmSync(work, { recursive: true, force: true }))
  const repo = path.join(work, 'releases')
  const target = path.join(work, 'gateway')
  const source = path.join(work, 'source')
  const version = fs.readFileSync(path.join(REPO_ROOT, 'VERSION'), 'utf8').trim()
  for (const name of ['scripts', 'src/lib', 'src/server.mjs', 'CHANGELOG.md', 'VERSION',
    'package.json', 'package-lock.json', 'LICENSE', 'web/LICENSE']) {
    fs.cpSync(path.join(REPO_ROOT, name), path.join(source, name), { recursive: true })
  }
  const dist = path.join(REPO_ROOT, 'web/dist')
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    fs.cpSync(dist, path.join(source, 'web/dist'), { recursive: true })
  } else {
    fs.mkdirSync(path.join(source, 'web/dist'), { recursive: true })
    fs.writeFileSync(path.join(source, 'web/dist/index.html'), 'Codex-VMapi')
  }
  execFileSync('python3', ['scripts/host/online-update.py', '--pack', repo], { cwd: source })
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'tag.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: repo })
  git('init', '-q')
  git('add', 'release.tar', 'release.json')
  git('commit', '-qm', 'fixture')
  git('tag', '-a', 'codex-vmapi-v' + version, '-m', 'release')
  for (const name of ['scripts/host/online-update.py', 'scripts/host/replace-all-files.py',
    'package.json', 'package-lock.json', 'LICENSE', 'web/LICENSE']) {
    fs.cpSync(path.join(source, name), path.join(target, name))
  }
  fs.mkdirSync(path.join(target, 'src'))
  fs.writeFileSync(path.join(target, 'src/server.mjs'), '// previous')
  fs.writeFileSync(path.join(target, 'VERSION'), '0.0.1\n')
  fs.mkdirSync(path.join(target, '.runtime'))
  fs.writeFileSync(path.join(target, '.runtime/update-repo'), pathToFileURL(repo).href)
  const gateway = await startGateway({ project: target })
  try {
    const status = await api(gateway, 'GET', '/api/panel/version')
    const { latest, revision, current } = status.json.data
    assert.equal(current, '0.0.1')
    assert.equal(latest, version)
    const body = { confirm: true, version, revision }
    const result = await api(gateway, 'POST', '/api/panel/update', { body })
    assert.equal(result.status, 200, result.text)
    assert.equal(result.json.data.restart_required, true)
    assert.equal(result.json.data.installed, version)
    assert.equal((await api(gateway, 'GET', '/api/panel/me')).json.data.version, current)
    assert.equal((await api(gateway, 'POST', '/api/panel/update', { body })).status, 409)
    assert.match((await api(gateway, 'GET', '/console')).text, /Codex-VMapi/)
    assert.deepEqual(fs.readFileSync(path.join(target, 'src/server.mjs')), fs.readFileSync(path.join(source, 'src/server.mjs')))
  } finally {
    await gateway.stop()
  }
})
