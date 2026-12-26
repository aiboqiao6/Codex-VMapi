import { describe, expect, it } from 'vitest'
import { antBridgeUrl } from './ant-browser-api'

describe('Ant local bridge address', () => {
  it('uses only the configured local gateway host and fixed companion port', () => {
    expect(antBridgeUrl('', 'http://127.0.0.1:8789')).toBe(
      'http://127.0.0.1:8790'
    )
    expect(antBridgeUrl('http://localhost:8789', 'http://localhost:4173')).toBe(
      'http://localhost:8790'
    )
  })
  it('never sends panel credentials to an arbitrary host or mixed-content endpoint', () => {
    for (const base of [
      'https://example.com',
      'http://192.168.1.10:8789',
      'http://127.0.0.1.evil.test',
      'https://localhost:8789',
    ]) {
      expect(() => antBridgeUrl(base, 'http://127.0.0.1:8789')).toThrow()
    }
    expect(() =>
      antBridgeUrl('http://127.0.0.1:8789', 'https://example.com')
    ).toThrow()
  })
})
