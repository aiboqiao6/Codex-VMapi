import { browserError } from './ant-browser.mjs'

/** Local companion API: validates the live gateway session on every request. Never accepts an Ant profile ID. */
export function createAntBridgeHandler({ service, authorize, origins }) {
  const allowed = new Set(origins)
  return async (req, res) => {
    const origin = req.headers.origin
    const send = (status, body) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        vary: 'Origin',
        ...(origin && allowed.has(origin)
          ? {
              'access-control-allow-origin': origin,
              'access-control-allow-methods': 'GET, POST, OPTIONS',
              'access-control-allow-headers': 'Authorization, Content-Type',
            }
          : {}),
      })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    try {
      if (origin && !allowed.has(origin)) throw browserError(403, '不允许此控制台来源访问本机 Ant 适配服务')
      const route = new URL(req.url, 'http://localhost').pathname.match(
        /^\/api\/ant\/vms\/(vm-\d{2,6})(?:\/(export|sync|start|stop))?$/,
      )
      if (!route) throw browserError(404, '浏览器接口不存在')
      if (req.method === 'OPTIONS') return send(204)
      const operation = route[2] || 'status'
      if (req.method !== (operation === 'status' ? 'GET' : 'POST')) throw browserError(405, '不支持的请求方法')
      const authorization = req.headers.authorization || ''
      if (!/^Bearer \S+$/.test(authorization)) throw browserError(401, '请先登录网关控制台')
      const identity = await authorize(authorization.slice(7))
      if (identity?.role !== 'admin') throw browserError(403, '仅管理员可管理指纹浏览器')
      if (req.method === 'POST') {
        let body = '',
          bytes = 0
        for await (const chunk of req) {
          bytes += chunk.length
          if (bytes > 4096) throw browserError(413, '请求体过大')
          body += chunk
        }
        let parsed
        try {
          parsed = body ? JSON.parse(body) : {}
        } catch {
          throw browserError(400, 'JSON 格式无效')
        }
        if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' || Object.keys(parsed).length)
          throw browserError(400, '此接口不接受自定义浏览器操作参数')
      }
      return send(200, { ok: true, data: await service[operation](route[1]) })
    } catch (error) {
      const known = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
      if (!known) console.warn('[ant-bridge] request failed', { code: error.code || error.name })
      return send(known ? error.status : 502, {
        ok: false,
        error: {
          code: error.code || 'ant_bridge_unavailable',
          message: known ? error.message : 'Ant 适配连接失败，请检查本机浏览器和适配服务',
        },
      })
    }
  }
}
