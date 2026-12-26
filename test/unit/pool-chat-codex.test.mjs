import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { CodexPoolClient } from '../../tools/pool-chat/codex-client.mjs'

function fixture(t, mode = 'ok') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-codex-test-'))
  const workspace = path.join(home, 'work'); fs.mkdirSync(workspace)
  const binary = path.join(home, 'fake-codex')
  fs.writeFileSync(binary, `#!/usr/bin/env node\nconst fs=require('node:fs');let prompt='';process.stdin.on('data',p=>prompt+=p);process.stdin.on('end',()=>{\nfs.writeFileSync(${JSON.stringify(path.join(home, 'observed.json'))},JSON.stringify({args:process.argv.slice(2),home:process.env.CODEX_HOME,cwd:process.cwd(),key:process.env.POOL_CHAT_CODEX_API_KEY,prompt}));\nconst emit=x=>console.log(JSON.stringify(x));\nemit({type:'thread.started',thread_id:'fixture-native-thread'});\nif(${JSON.stringify(mode)}==='hang') {setTimeout(()=>{},30000);return}\nif(${JSON.stringify(mode)}==='fail'){emit({type:'turn.failed',error:{message:'synthetic-pool-key'}});process.exitCode=1;return}\nemit({type:'item.completed',item:{type:'command_execution',command:'pwd',aggregated_output:process.cwd(),exit_code:0,status:'completed'}});\nemit({type:'item.completed',item:{type:'agent_message',text:'Native answer'}});\nemit({type:'turn.completed',usage:{input_tokens:20,output_tokens:5}});\n});\n`, { mode: 0o755 })
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const client = new CodexPoolClient({ home, baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic-pool-key', codexBin: binary, cwd: workspace, timeoutMs: 3000 })
  return { home, workspace, binary, client, options: { home, baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic-pool-key', codexBin: binary, cwd: workspace, timeoutMs: 3000 } }
}
const request = content => ({ model: 'gpt-fixture', effort: 'high', content, conversationId: 'agent-42' })

test('native Codex owns tools and history; opaque ID resumes the exact thread across clients', async t => {
  const f = fixture(t), events = []
  const result = await f.client.send({ ...request('Question'), onEvent: event => events.push(event) })
  assert.equal(result.text, 'Native answer')
  assert.equal(result.engine, 'codex')
  assert.equal(result.thread_id, 'fixture-native-thread')
  assert.equal(result.turn, 1)
  assert.ok(events.some(event => event.item?.type === 'command_execution'))
  assert.equal(result.tools.length, 1)
  let observed = JSON.parse(fs.readFileSync(path.join(f.home, 'observed.json')))
  assert.equal(observed.key, 'synthetic-pool-key')
  assert.equal(observed.args.includes('synthetic-pool-key'), false)
  assert.ok(observed.args.includes('--ignore-user-config'))
  assert.ok(observed.args.includes('model_providers.vm2api_pool.requires_openai_auth=false'))
  assert.ok(observed.home.startsWith(f.home))
  const second = new CodexPoolClient(f.options)
  assert.equal((await second.send(request('Follow-up'))).turn, 2)
  observed = JSON.parse(fs.readFileSync(path.join(f.home, 'observed.json')))
  assert.ok(observed.args.includes('resume'))
  assert.ok(observed.args.includes('fixture-native-thread'))
  assert.equal(observed.prompt, 'Follow-up')
  assert.equal((await second.history('agent-42')).turns.length, 2)
  assert.equal(JSON.stringify(await second.history('agent-42')).includes('synthetic-pool-key'), false)
})

test('workspace identity cannot change silently; unknown subprocess failures retain pending without leaking key', async t => {
  const f = fixture(t, 'fail')
  await assert.rejects(f.client.send(request('Question')), error => error.code === 'codex_turn_failed' && !error.message.includes('synthetic-pool-key'))
  await assert.rejects(f.client.send(request('Again')), { code: 'pending_turn' })
  await f.client.recover('agent-42')
  fs.mkdirSync(path.join(f.home, 'other-work'))
  const other = new CodexPoolClient({ ...f.options, cwd: path.join(f.home, 'other-work') })
  await assert.rejects(other.send(request('Different workspace')), { code: 'workspace_mismatch' })
})

test('timeout stops native process and retains uncertainty; same-ID concurrent calls are locked', async t => {
  const f = fixture(t, 'hang')
  const client = new CodexPoolClient({ ...f.options, timeoutMs: 160 })
  const started = client.send(request('Question'))
  const rejection = assert.rejects(started, { code: 'request_timeout' })
  await new Promise(resolve => setTimeout(resolve, 50))
  await assert.rejects(client.send(request('Overlap')), { code: 'conversation_busy' })
  await rejection
  const state = await client.history('agent-42')
  assert.equal(state.turns.length, 0)
  assert.ok(state.pending)
})

test('CLI defaults to native tools and JSONL can continue a configured Codex conversation', async t => {
  const f = fixture(t)
  const run = (args, input = '', environment = {}) => new Promise(resolve => {
    const child = spawn(process.execPath, [path.resolve('tools/pool-chat/cli.mjs'), ...args], { env: { ...process.env, POOL_CHAT_HOME: f.home, POOL_CHAT_ENGINE: '', POOL_CHAT_API_KEY: '', POOL_CHAT_BASE_URL: '', POOL_CHAT_CWD: '', POOL_CHAT_SANDBOX: '', ...environment }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', part => { stdout += part }); child.stderr.on('data', part => { stderr += part })
    child.on('close', code => resolve({ code, stdout, stderr })); child.stdin.end(input)
  })
  let out = await run(['configure', '--base-url', 'http://127.0.0.1:1/v1', '--codex-bin', f.binary, '--cwd', f.workspace, '--api-key-stdin'], 'synthetic-pool-key')
  assert.equal(out.code, 0, out.stderr)
  assert.equal(JSON.parse(out.stdout).engine, 'codex')
  out = await run(['send', '--model', 'gpt-fixture', '--effort', 'high', '--content', 'question', '--conversation-id', 'cli-native'])
  assert.equal(out.code, 0, out.stderr)
  assert.equal(JSON.parse(out.stdout).tools[0].type, 'command_execution')
  out = await run(['serve'], JSON.stringify({ id: 'native-follow-up', model: 'gpt-fixture', effort: 'high', content: 'continue', conversation_id: 'cli-native' }) + '\n')
  assert.equal(out.code, 0, out.stderr)
  const reply = JSON.parse(out.stdout)
  assert.equal(reply.id, 'native-follow-up')
  assert.equal(reply.result.turn, 2)
  assert.equal(reply.result.thread_id, 'fixture-native-thread')
  out = await run(['configure', '--cwd', f.workspace, '--sandbox', 'read-only'])
  assert.equal(out.code, 0, out.stderr)
  const saved = JSON.parse(fs.readFileSync(path.join(f.home, 'config.json')))
  assert.equal(saved.cwd, fs.realpathSync(f.workspace))
  assert.equal(saved.sandbox, 'read-only')
  const other = path.join(f.home, 'other work'); fs.mkdirSync(other)
  const line = value => JSON.stringify({ model: 'gpt-fixture', effort: 'high', content: 'question', ...value }) + '\n'
  out = await run(['serve'], line({ conversation_id: 'default-settings' }) + line({ conversation_id: 'override-settings', cwd: other, sandbox: 'danger-full-access' }) + line({ conversation_id: 'bad-settings', cwd: 123 }))
  assert.equal(out.code, 0, out.stderr)
  const replies = out.stdout.trim().split('\n').map(JSON.parse)
  assert.equal(replies[0].result.cwd, fs.realpathSync(f.workspace))
  assert.equal(replies[0].result.sandbox, 'read-only')
  assert.equal(replies[1].result.cwd, fs.realpathSync(other))
  assert.equal(replies[1].result.sandbox, 'danger-full-access')
  assert.equal(replies[2].ok, false)
  out = await run(['send', '--model', 'gpt-fixture', '--effort', 'high', '--content', 'question', '--conversation-id', 'env-settings'], '', { POOL_CHAT_CWD: other, POOL_CHAT_SANDBOX: 'workspace-write' })
  assert.equal(out.code, 0, out.stderr)
  assert.equal(JSON.parse(out.stdout).cwd, fs.realpathSync(other))
  assert.equal(JSON.parse(out.stdout).sandbox, 'workspace-write')
})

test('SDK accepts per-turn workspace and all three native permission modes; invalid options fail before spawn', async t => {
  const f = fixture(t)
  const other = path.join(f.home, 'sdk work'); fs.mkdirSync(other)
  for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access']) {
    const result = await f.client.send({ ...request('Question'), conversationId: sandbox, cwd: other, sandbox })
    assert.equal(result.cwd, fs.realpathSync(other))
    assert.equal(result.sandbox, sandbox)
    const observed = JSON.parse(fs.readFileSync(path.join(f.home, 'observed.json')))
    assert.ok(observed.args.includes('sandbox_mode=' + JSON.stringify(sandbox)))
    assert.equal(observed.cwd, fs.realpathSync(other))
  }
  await assert.rejects(f.client.send({ ...request('invalid'), sandbox: 'anything' }), { code: 'invalid_config' })
  await assert.rejects(f.client.send({ ...request('invalid'), cwd: 17 }), { code: 'invalid_config' })
  await assert.rejects(f.client.send({ ...request('invalid'), cwd: '' }), { code: 'invalid_config' })
})
