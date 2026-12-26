import { expect, it } from 'vitest'
import { settingsPatch, settingsValidation } from './settings-patch'

it('saves changed sections without replaying old kernel settings', () => {
  const baseline = {
    inference: { engine: 'rust' },
    compatibility: { old: true },
    logging: { mode: 'normal' },
    sticky: { enabled: true },
  }
  expect(
    settingsPatch({ ...baseline, logging: { mode: 'debug' } }, baseline)
  ).toEqual({ logging: { mode: 'debug' } })
  expect(settingsPatch(baseline, baseline)).toEqual({})
})

it('sends only the edited current field without retired config or secret status flags', () => {
  const baseline = {
    codex: {
      account_testing: {
        enabled: true,
        judge_model: 'retired',
        prompt: 'keep',
      },
      clients: { official_codex: 'reject', openai_compatible: 'allow' },
    },
    notify: { telegram: { bot_token_set: true, chat_id: 'old' } },
  }
  const draft = structuredClone(baseline)
  draft.codex.account_testing.enabled = false
  draft.notify.telegram.chat_id = 'new'
  expect(settingsPatch(draft, baseline)).toEqual({
    codex: { account_testing: { enabled: false } },
    notify: { telegram: { chat_id: 'new' } },
  })
})

it('blocks missing and invalid numbers before JSON can turn them into null', () => {
  for (const value of ['', NaN, Infinity, -1, 0.5, 121])
    expect(
      settingsValidation({ console: { account_refresh_seconds: value } })
    ).toBeTruthy()
  expect(
    settingsValidation({
      failover: { max_account_switches: 0 },
      console: { account_refresh_seconds: 0 },
    })
  ).toBeUndefined()
  expect(
    settingsValidation({ logging: { retain_days: 2, debug_retain_days: 3 } })
  ).toBeTruthy()
})
