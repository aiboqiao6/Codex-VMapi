import { ApiError } from '@/lib/api'
import { apiBase, sessionToken } from '@/lib/session'

export function antBridgeUrl(base: string, pageOrigin: string) {
  const url = new URL(base || pageOrigin)
  if (
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.protocol !== 'http:' ||
    new URL(pageOrigin).protocol !== 'http:'
  )
    throw new Error(
      '请在安装 Ant 的这台 Mac 上，通过本机 HTTP 控制台管理浏览器环境'
    )
  return 'http://' + url.hostname + ':8790'
}

export type AntProfile = {
  profileId: string
  profileName: string
  running: boolean
  debugReady: boolean
  coreId: string
}
export type AntStatus = {
  connected: boolean
  profile: AntProfile | null
  networkAllowed: boolean
  hardware: { logicalCpus: string; deviceRamGb: string; timezone: string }
  limitations: string
}
export type AntExport = {
  payload: Record<string, unknown>
  format: string
  note: string
}

export async function antBrowserApi<T>(id: string, action = ''): Promise<T> {
  const token = sessionToken()
  if (!token) throw new ApiError('请先登录网关', 401)
  const base = antBridgeUrl(apiBase(), location.origin)
  let res: Response
  try {
    res = await fetch(
      base +
        '/api/ant/vms/' +
        encodeURIComponent(id) +
        (action ? '/' + action : ''),
      {
        method: action ? 'POST' : 'GET',
        credentials: 'omit',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: action ? '{}' : undefined,
        signal: AbortSignal.timeout(action === 'start' ? 100000 : 20000),
      }
    )
  } catch {
    throw new Error(
      '本机 Ant 适配服务未响应，请检查适配服务是否运行，并允许浏览器访问本地网络'
    )
  }
  const json = await res.json()
  if (!res.ok || json.ok === false)
    throw new ApiError(json.error?.message || '浏览器操作失败', res.status)
  return json.data as T
}
