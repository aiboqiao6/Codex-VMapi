import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyOauthIdentity,
  flattenOauthIdentity,
  oauthIdentityComplete,
} from '../../src/lib/oauth/oauth-identity.mjs'
import { normalizeOauth } from '../../src/lib/oauth/oauth-credentials.mjs'
import { liveOauthToSetupToken } from '../../src/lib/oauth/credential-mode.mjs'

test('flattenOauthIdentity reads oauth_account bootstrap shape', () => {
  assert.deepEqual(
    flattenOauthIdentity({
      oauth_account: {
        account_uuid: 'acct-1',
        account_email: 'user@example.com',
        organization_uuid: 'org-1',
      },
    }),
    { email: 'user@example.com', account_uuid: 'acct-1', org_uuid: 'org-1', subscription_type: null },
  )
})

test('flattenOauthIdentity reads token account/organization objects', () => {
  assert.deepEqual(
    flattenOauthIdentity({
      account: { uuid: 'acct-2', email_address: 'two@example.com' },
      organization: { uuid: 'org-2' },
    }),
    { email: 'two@example.com', account_uuid: 'acct-2', org_uuid: 'org-2', subscription_type: null },
  )
})

test('flattenOauthIdentity ignores empty strings', () => {
  assert.deepEqual(flattenOauthIdentity({ email: '', account_uuid: '   ', org_uuid: null }), {
    email: null,
    account_uuid: null,
    org_uuid: null,
    subscription_type: null,
  })
})

test('flattenOauthIdentity keeps the plan from the exchange profile and text', () => {
  assert.equal(
    flattenOauthIdentity({ organization: { organization_type: 'claude_max', uuid: 'org-m' } }).subscription_type,
    'max',
  )
  assert.equal(flattenOauthIdentity({ account: { has_claude_pro: true, uuid: 'acct-p' } }).subscription_type, 'pro')
  assert.equal(flattenOauthIdentity({ text: 'Plan: Claude Max 20x' }).subscription_type, 'max')
})




test('applyOauthIdentity writes email_address together with email', () => {
  const out = applyOauthIdentity({ access_token: 't' }, { email: 'a@b.c', account_uuid: 'a', org_uuid: 'o' })
  assert.equal(out.email_address, 'a@b.c')
})



test('liveOauthToSetupToken keeps flattened identity', () => {
  const out = liveOauthToSetupToken({
    access_token: 'sk-ant-oat01-LIVE',
    refresh_token: 'sk-ant-ort01-LIVE',
    oauth_account: {
      account_uuid: 'acct-live',
      account_email: 'live@example.com',
      organization_uuid: 'org-live',
    },
  })
  assert.equal(out.type, 'setup-token')
  assert.equal(out.email, 'live@example.com')
  assert.equal(out.account_uuid, 'acct-live')
  assert.equal(out.org_uuid, 'org-live')
})
