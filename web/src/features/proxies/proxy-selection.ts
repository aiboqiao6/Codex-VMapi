export type ProxySelectionAction =
  'probe' | 'geo' | 'enable' | 'disable' | 'delete'

/** Explicit single-proxy requests preserve backend ownership and running-container guards. */
export async function runProxySelection(
  ids: readonly string[],
  action: ProxySelectionAction,
  request: (
    path: string,
    options: { method: string; body?: string }
  ) => Promise<unknown>
) {
  if (
    !ids.length ||
    ids.some((id) => typeof id !== 'string' || !id.trim()) ||
    !['probe', 'geo', 'enable', 'disable', 'delete'].includes(action)
  )
    throw Error('请先选择代理')
  const success: string[] = [],
    failed: { id: string; message: string }[] = []
  for (const id of new Set(ids)) {
    try {
      const result = (await request(
        '/api/panel/proxies/' +
          encodeURIComponent(id) +
          (action === 'delete' ? '' : '/' + action),
        {
          method: action === 'delete' ? 'DELETE' : 'POST',
          ...(action === 'geo'
            ? { body: JSON.stringify({ force: true }) }
            : {}),
        }
      )) as { probe?: { ok?: boolean }; ok?: boolean }
      if (result?.probe?.ok === false || result?.ok === false)
        throw Error('检测失败')
      success.push(id)
    } catch {
      failed.push({ id, message: '操作失败，请查看该代理状态或日志' })
    }
  }
  return { success, failed }
}
