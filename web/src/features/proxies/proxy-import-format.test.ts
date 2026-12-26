import { describe, expect, it } from 'vitest'
import {
  detectProxyImportFormat,
  normalizeProxyImportText,
} from '../../../../src/lib/vm/proxy-import-format.mjs'

describe('pasted proxy configuration detection', () => {
  it('recognizes full YAML, snippets, JSON and Markdown without a manual mode switch', () => {
    for (const text of [
      '# exported\nmixed-port: 7890\nproxies:\n  - name: x',
      'name: node\ntype: socks5\nserver: example.invalid\nport: 1080',
      '- {name: x, type: socks5, server: x, port: 1080}',
      '{"proxies":[]}',
      '[{"type":"socks5"}]',
      '```yaml\nproxies: []\n```',
      '\ufeff---\nproxies: []',
    ]) {
      expect(detectProxyImportFormat(text, 'lines')).toBe('yaml')
    }
  })
  it('keeps SOCKS addresses and IPv6 endpoints as lines', () => {
    for (const text of [
      'socks5://user:pass@host:1080',
      '[2001:db8::1]:1080',
      'host:1080:user:password',
      '# notes\nexample.com:1080',
    ]) {
      expect(detectProxyImportFormat(text)).toBe('lines')
    }
  })
  it('normalizes only a complete outer code fence and preserves credentials', () => {
    expect(
      normalizeProxyImportText(
        '\ufeff```yaml\nproxies:\n - {password: "p:a#ss"}\n```'
      )
    ).toBe('proxies:\n - {password: "p:a#ss"}')
    expect(normalizeProxyImportText('password: "```"')).toBe('password: "```"')
    expect(normalizeProxyImportText(null)).toBe('')
  })
})
