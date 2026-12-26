import { expect, it } from 'vitest'
import { runProxySelection } from './proxy-selection'

it('only calls selected individual proxy endpoints, deduplicates and retains failures', async () => {
  const calls: string[] = []
  const result = await runProxySelection(
    ['p-a', 'p-b', 'p-a'],
    'probe',
    async (path) => {
      calls.push(path)
      return { probe: { ok: path.includes('p-a') } }
    }
  )
  expect(calls).toEqual([
    '/api/panel/proxies/p-a/probe',
    '/api/panel/proxies/p-b/probe',
  ])
  expect(result.success).toEqual(['p-a'])
  expect(result.failed.map((row) => row.id)).toEqual(['p-b'])
})
it('empty selections never fall back to a whole-pool request', async () => {
  await expect(
    runProxySelection([], 'geo', async () => {
      throw Error('must not call')
    })
  ).rejects.toThrow()
})
it('continues past a rejected request and deletes only explicit IDs', async () => {
  const calls: unknown[] = []
  const result = await runProxySelection(
    ['p-a', 'p-b'],
    'delete',
    async (path, options) => {
      calls.push([path, options.method])
      if (path.endsWith('p-a')) throw Error('in use')
      return {}
    }
  )
  expect(calls).toEqual([
    ['/api/panel/proxies/p-a', 'DELETE'],
    ['/api/panel/proxies/p-b', 'DELETE'],
  ])
  expect(result.failed[0].id).toBe('p-a')
  expect(result.success).toEqual(['p-b'])
})
