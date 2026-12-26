import { describe, expect, it } from 'vitest'
import {
  prepareProxyImport,
  proxyYamlNodes,
  readProxyYamlFile,
} from './proxy-import-file'

describe('proxy YAML files', () => {
  it('prepares pasted snippets as a full node list for existing YAML import APIs', () => {
    const result = prepareProxyImport(
      '```yaml\nname: synthetic\ntype: socks5\nserver: example.invalid\nport: 1080\n```'
    )
    expect(result.format).toBe('yaml')
    expect(JSON.parse(result.text).proxies[0].server).toBe('example.invalid')
  })
  it('rejects malformed YAML before sending an import and leaves SOCKS credentials intact', () => {
    expect(() => prepareProxyImport('proxies: [broken')).toThrow('YAML')
    expect(prepareProxyImport('socks5://u:p%3Aa@host:1080').text).toBe(
      'socks5://u:p%3Aa@host:1080'
    )
  })
  it('lists importable nodes by stable position without exposing credentials', () => {
    const nodes = proxyYamlNodes(`proxies:
  - {name: Same, type: vless, server: first.example, port: 443, uuid: 11111111-1111-4111-8111-111111111111}
  - {name: Same, type: socks5, server: second.example, port: 1080, username: alice, password: secret}
`)
    expect(nodes).toEqual([
      { index: 0, name: 'Same', protocol: 'vless', server: 'first.example' },
      { index: 1, name: 'Same', protocol: 'socks5', server: 'second.example' },
    ])
    expect(JSON.stringify(nodes)).not.toMatch(/11111111|alice|secret/)
  })
  it('reads YAML and YML contents without changing credentials', async () => {
    const text = 'proxies:\n  - {name: test, password: "p:a#ss"}'
    for (const name of ['nodes.yaml', 'NODES.YML']) {
      await expect(
        readProxyYamlFile({ name, size: 100, text: async () => text })
      ).resolves.toBe(text)
    }
  })
  it('rejects non-YAML and oversized files before reading them', async () => {
    for (const file of [
      { name: 'bad.txt', size: 10 },
      { name: 'big.yaml', size: 1048577 },
    ]) {
      await expect(
        readProxyYamlFile({
          ...file,
          text: async () => {
            throw new Error('should not read')
          },
        })
      ).rejects.not.toThrow('should not read')
    }
  })
  it('reports file read failures without returning old content or file internals', async () => {
    await expect(
      readProxyYamlFile({
        name: 'bad.yaml',
        size: 10,
        text: async () => {
          throw new Error('private error')
        },
      })
    ).rejects.toThrow('无法读取 YAML 文件')
    await expect(
      readProxyYamlFile({ name: 'empty.yaml', size: 0, text: async () => '' })
    ).rejects.toThrow('文件为空')
  })
})
