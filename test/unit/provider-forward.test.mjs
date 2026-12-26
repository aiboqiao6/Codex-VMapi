import test from 'node:test'
import assert from 'node:assert/strict'
import { forwardProviderHttp } from '../../src/lib/transport/provider-http.mjs'
import { forwardApi } from '../../src/lib/transport/api-kernel-client.mjs'

test('retired providers cannot open a socket or fall back to the CLI', async () => {
  for (const forward of [forwardProviderHttp, forwardApi]) {
    await assert.rejects(forward({ url: 'https://example.invalid' }), { status: 410, code: 'provider_removed' })
  }
})
