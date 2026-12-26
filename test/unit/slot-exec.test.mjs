import test from 'node:test'
import assert from 'node:assert/strict'
import { slotExecArgv, slotExecCmd, slotExecContainer } from '../../src/lib/vm/slot-exec.mjs'

const docker = { id: 'vm-01', runtime: { type: 'docker' } }

test('slotExecContainer prefers runtime.container then kin-<n>', () => {
  assert.equal(slotExecContainer({ id: 'vm-03' }), 'kin-03')
  assert.equal(slotExecContainer({ id: 'vm-03', runtime: { container: 'custom-slot' } }), 'custom-slot')
})

test('docker exec argv is byte-identical for flag mapping', () => {
  assert.deepEqual(slotExecArgv(docker, ['sh', '-c', 'true']), ['exec', 'kin-01', 'sh', '-c', 'true'])
  assert.deepEqual(slotExecArgv(docker, ['kill', '-CHLD', '1']), ['exec', 'kin-01', 'kill', '-CHLD', '1'])
  assert.deepEqual(
    slotExecArgv(docker, ['/usr/local/bin/kin-worker', 'telemetry', '--config', '/run/kin/worker.json'], {
      detach: true,
    }),
    ['exec', '-d', 'kin-01', '/usr/local/bin/kin-worker', 'telemetry', '--config', '/run/kin/worker.json'],
  )
  assert.deepEqual(
    slotExecArgv(docker, ['/usr/local/bin/kin-worker', 'oauth', 'refresh', '--config', '/run/kin/worker.json'], {
      interactive: true,
      user: '10001:987',
    }),
    [
      'exec',
      '-i',
      '-u',
      '10001:987',
      'kin-01',
      '/usr/local/bin/kin-worker',
      'oauth',
      'refresh',
      '--config',
      '/run/kin/worker.json',
    ],
  )
  assert.deepEqual(
    slotExecArgv(docker, ['/home/kincli/.kin/kin-kernel', '--gateway-worker', '--config', '/run/kin/kernel.json'], {
      detach: true,
      env: ['KIN_SUBMIT_WAIT_MS=30000', 'KIN_SLOT_MAX_LIFETIME_SECS=604800'],
    }),
    [
      'exec',
      '-d',
      '-e',
      'KIN_SUBMIT_WAIT_MS=30000',
      '-e',
      'KIN_SLOT_MAX_LIFETIME_SECS=604800',
      'kin-01',
      '/home/kincli/.kin/kin-kernel',
      '--gateway-worker',
      '--config',
      '/run/kin/kernel.json',
    ],
  )
  assert.deepEqual(
    slotExecArgv(docker, ['true'], { user: '0', env: ['FOO=bar baz', 'QUX=a=b', 'EMPTY='], workdir: '/home/kincli' }),
    ['exec', '-u', '0', '-e', 'FOO=bar baz', '-e', 'QUX=a=b', '-e', 'EMPTY=', '-w', '/home/kincli', 'kin-01', 'true'],
  )
  assert.deepEqual(slotExecArgv(docker, ['bash'], { interactive: true, tty: true, user: '10001:987' }), [
    'exec',
    '-i',
    '-t',
    '-u',
    '10001:987',
    'kin-01',
    'bash',
  ])
})

test('slotExecCmd Docker preserves user and command',()=>{
 assert.deepEqual(slotExecCmd(docker,['sh','-c','true'],{user:'10001:987'}),{Cmd:['sh','-c','true'],User:'10001:987'})
})
