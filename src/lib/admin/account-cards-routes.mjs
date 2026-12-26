import { AccountCardsRepo } from '../db/repos/account-cards-repo.mjs'
import {
  ACCOUNT_CARD_BATCH_LIMIT,
  accountCardError,
  parseMailbox,
  parseAccountCardTotp,
  readAccountCardImport,
} from './account-card-format.mjs'

const prefix = '/api/panel/account-cards'
const qualityValues = new Set(['unknown', 'normal', 'degraded'])
const idPattern = /^\/([1-9]\d*)\/(password|mailboxes|totp)(?:\/([1-9]\d*))?$/

function objectBody(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw accountCardError('请求内容无效')
  return value
}

function planName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\u0000-\u001f]/u.test(value))
    throw accountCardError('请选择或填写套餐（最多 80 字）')
  return value.trim()
}

function selection(value) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > ACCOUNT_CARD_BATCH_LIMIT ||
    value.some((id) => !Number.isSafeInteger(id) || id <= 0)
  )
    throw accountCardError('请选择 1 至 5000 个账号')
  return [...new Set(value)]
}

/** Called only after normal panel authentication and role authorization. */
export function createAccountCardsHandler({ dataDir, json, readBody }) {
  let store
  const repo = () => (store ??= new AccountCardsRepo(dataDir))
  return async function handleAccountCards(req, res, url) {
    const route = url.pathname.slice(prefix.length)
    const item = idPattern.exec(route)
    const reply = (data) => json(res, 200, { ok: true, data })
    res.setHeader('Cache-Control', 'no-store')
    if (req.apiKeyKind === 'master') {
      return json(res, 403, {
        ok: false,
        error: { message: '请使用管理员面板账号登录', code: 'panel_session_required' },
      })
    }
    try {
      if (!route && req.method === 'GET') {
        const offset = Number(url.searchParams.get('offset') || '0')
        const query = url.searchParams.get('q')?.trim() || ''
        if (!Number.isSafeInteger(offset) || offset < 0 || query.length > 256) throw accountCardError('列表参数无效')
        return reply(repo().list(offset, query))
      }
      if (route === '/import' && req.method === 'POST') {
        const body = objectBody(await readBody(req, 2 * 1024 * 1024))
        const plan = planName(body.plan)
        const { cards, ignored } = readAccountCardImport(body.text)
        return reply({ ...repo().importCards(cards, plan), ignored })
      }
      if (route === '/degraded' && req.method === 'DELETE') return reply({ deleted: repo().deleteDegraded() })
      if (!route && ['PATCH', 'DELETE'].includes(req.method)) {
        const body = objectBody(await readBody(req, 128 * 1024))
        const ids = selection(body.ids)
        if (req.method === 'DELETE') return reply({ deleted: repo().delete(ids) })
        const plan = Object.hasOwn(body, 'plan') ? planName(body.plan) : undefined
        const quality = body.quality
        if (quality !== undefined && !qualityValues.has(quality)) throw accountCardError('降智状态无效')
        if (plan === undefined && quality === undefined) throw accountCardError('请选择要修改的套餐或降智状态')
        return reply({ updated: repo().update(ids, { plan, quality }) })
      }
      if (item) {
        const [, cardId, action, mailboxId] = item
        const id = Number(cardId)
        if (!Number.isSafeInteger(id) || (mailboxId && !Number.isSafeInteger(Number(mailboxId))))
          throw accountCardError('编号无效')
        if (req.method === 'PUT' && action === 'totp' && !mailboxId) {
          const body = objectBody(await readBody(req, 16 * 1024))
          repo().replaceTotp(id, parseAccountCardTotp(body.value))
          return reply({ updated: true })
        }
        if (req.method === 'GET' && action === 'password' && !mailboxId) return reply({ password: repo().password(id) })
        if (req.method === 'POST' && action === 'mailboxes' && !mailboxId) {
          const body = objectBody(await readBody(req, 16 * 1024))
          const mailbox = parseMailbox(body.text)
          return reply(repo().saveMailbox(id, mailbox))
        }
        if (req.method === 'GET' && action === 'mailboxes' && mailboxId) {
          res.writeHead(302, {
            Location: repo().mailboxUrl(id, Number(mailboxId)),
            'Referrer-Policy': 'no-referrer',
          })
          return res.end()
        }
      }
      throw accountCardError('卡密管理接口不存在', 404)
    } catch (error) {
      if (error.body?.error) {
        return json(res, error.status, {
          ok: false,
          error: {
            code: error.body.error.code,
            message: error.status === 413 ? '导入内容过大，请拆分批次' : '请求内容无效',
          },
        })
      }
      if (error.status === 400 || error.status === 404) {
        return json(res, error.status, { ok: false, error: { message: error.message } })
      }
      console.warn('[account-cards]', { method: req.method, code: error.code || error.name })
      return json(res, 503, { ok: false, error: { message: '卡密存储暂不可用', code: 'account_cards_unavailable' } })
    }
  }
}
