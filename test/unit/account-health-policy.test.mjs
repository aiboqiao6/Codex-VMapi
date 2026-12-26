import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PELICAN_PROMPT,
  normalizeAccountTesting,
  accountFailureKind,
  accountHealthBlocked,
} from '../../src/lib/pool/account-health-policy.mjs'

test('account testing defaults retain the exact pelican prompt and two-day retest interval', () => {
  assert.equal(
    DEFAULT_PELICAN_PROMPT,
    '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要有任何限制',
  )
  assert.equal(normalizeAccountTesting().retest_interval_hours, 48)
  assert.equal(normalizeAccountTesting({ retest_interval_hours: -1 }).retest_interval_hours, 48)
})

test('exact overload message is quarantined immediately; unrelated 503 is not degraded', () => {
  assert.equal(
    accountFailureKind({
      status: 503,
      body: { error: { message: 'Our servers are currently overloaded. Please try again later.' } },
    }),
    'overloaded',
  )
  assert.equal(accountFailureKind({ status: 503, body: { error: { message: 'Server unavailable' } } }), null)
})

test('OAuth failure is distinguished from network and permission errors', () => {
  assert.equal(accountFailureKind({ status: 401, body: { error: { code: 'invalid_grant' } } }), 'login_required')
  assert.equal(accountFailureKind({ status: 400, body: { error: { code: 'refresh_token_reused' } } }), 'login_required')
  assert.equal(
    accountFailureKind({ status: 401, transportError: true, body: { error: { message: 'ECONNRESET' } } }),
    null,
  )
  assert.equal(accountFailureKind({ status: 403, body: { error: { code: 'content_policy_violation' } } }), null)
  assert.equal(accountFailureKind({ status: 0, body: { error: { message: 'OAuth transport timeout' } } }), null)
})

test('official serverOverloaded is recognized in structured errors and legacy HTTP 200 streams', () => {
  for (const error of [
    { code: 'serverOverloaded' },
    { code: 'server_overloaded' },
    { codexErrorInfo: 'serverOverloaded' },
    { code: 'codex_turn_failed', message: '官方客户端回合失败（serverOverloaded）' },
  ]) {
    assert.equal(accountFailureKind({ ok: false, status: 200, body: { response: { error } } }), 'overloaded')
  }
  assert.equal(accountFailureKind({ ok: true, status: 200, body: { error: { code: 'serverOverloaded' } } }), null)
  assert.equal(accountFailureKind({ ok: false, status: 504, body: { error: { code: 'codex_request_timeout' } } }), null)
})

test('degraded cooldown does not expire back into business scheduling without a successful retest', () => {
  assert.equal(
    accountHealthBlocked({ account_health: { status: 'degraded', next_test_at: '2000-01-01T00:00:00Z' } }),
    true,
  )
  assert.equal(accountHealthBlocked({ account_health: { status: 'login_required' } }), true)
  assert.equal(accountHealthBlocked({ account_health: { status: 'healthy' } }), false)
})
