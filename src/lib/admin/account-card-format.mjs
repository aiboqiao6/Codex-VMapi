import { createHmac } from 'node:crypto'

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const MAIL_DOMAIN = /^[\p{L}\p{N}](?:[\p{L}\p{N}.-]*[\p{L}\p{N}])?\.[\p{L}\p{N}]+$/u
const ACCOUNT_MAX_LENGTH = 256
export const ACCOUNT_CARD_PERIOD_MS = 30_000
export const ACCOUNT_CARD_BATCH_LIMIT = 5_000

export function accountCardError(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

function decodeSeed(seed) {
  if (typeof seed !== 'string' || !/^[A-Z2-7]{8,256}$/.test(seed)) return null
  if ([1, 3, 6].includes(seed.length % 8)) return null
  const bytes = Buffer.alloc(Math.floor((seed.length * 5) / 8))
  let offset = 0
  let bits = 0
  let value = 0
  for (const digit of seed) {
    value = (value << 5) | BASE32.indexOf(digit)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes[offset++] = (value >>> bits) & 0xff
    }
  }
  return (value & ((1 << bits) - 1)) === 0 ? bytes : null
}

function normalizeSeed(value) {
  return value?.replace(/\s+/g, '').replace(/=+$/, '').toUpperCase()
}

export function parseAccountCardTotp(value) {
  const invalid = () => accountCardError('请输入有效的 Base32 密钥或 TOTP 二维码')
  if (typeof value !== 'string' || value.length > 4096) throw invalid()
  if (/^otpauth:/i.test(value.trim())) {
    let url
    try {
      url = new URL(value.trim())
    } catch {
      throw invalid()
    }
    if (
      url.hostname !== 'totp' ||
      url.port ||
      url.username ||
      url.password ||
      url.searchParams.getAll('secret').length !== 1
    )
      throw invalid()
    const algorithm = url.searchParams.get('algorithm')?.toUpperCase() ?? 'SHA1'
    const digits = url.searchParams.get('digits') ?? '6'
    const period = url.searchParams.get('period') ?? '30'
    if (algorithm !== 'SHA1' || digits !== '6' || period !== '30')
      throw accountCardError('仅支持 SHA1、6 位、30 秒周期的 TOTP 二维码')
    value = url.searchParams.get('secret')
  }
  const seed = normalizeSeed(value)
  if (!decodeSeed(seed)) throw invalid()
  return seed
}

/** RFC 6238, six digits and a 30-second step. The seed is never sent to the UI. */
export function accountCardTotp(seed, now) {
  const key = decodeSeed(seed)
  if (!key) throw new Error('invalid_stored_totp_seed')
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(now / ACCOUNT_CARD_PERIOD_MS)))
  const digest = createHmac('sha1', key).update(counter).digest()
  const offset = digest[digest.length - 1] & 0x0f
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

function importFields(line) {
  const regular = line.split(/-+/, 3)
  const at = line.indexOf('@')
  if (at < 1 || at >= ACCOUNT_MAX_LENGTH || !/^[^\s<>@]+$/u.test(line.slice(0, at))) return regular
  const plainAccount = at > regular[0].length && Boolean(decodeSeed(normalizeSeed(regular[2])))
  if (plainAccount && !regular[1]?.includes('@')) return regular
  const plainSeparator = plainAccount ? /^-+/.exec(line.slice(regular[0].length))[0].length : 0

  const separators = /-+/g
  separators.lastIndex = at + 1
  let firstEmail
  for (let match = separators.exec(line); match; match = separators.exec(line)) {
    const account = line.slice(0, match.index).trimEnd()
    if (account.length > ACCOUNT_MAX_LENGTH || /[\s@]/u.test(account.slice(at + 1))) break
    if (!MAIL_DOMAIN.test(account.slice(at + 1))) continue
    const rest = line.slice(separators.lastIndex)
    const candidate = [account, ...rest.split(/-+/, 2)]
    const width = match[0].length
    if (decodeSeed(normalizeSeed(candidate[2]))) return candidate
    firstEmail ??= { candidate, width }
    if (width > 1 || match.index !== account.length || /^\s/u.test(rest)) break
  }
  return firstEmail && firstEmail.width > plainSeparator ? firstEmail.candidate : regular
}

/** Each nonempty line can contribute one account. Fields after the seed are ignored. */
export function readAccountCardImport(text) {
  if (typeof text !== 'string' || !text.trim()) throw accountCardError('请粘贴要导入的卡密')
  const cards = []
  let ignored = 0
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim().replace(/\\$/, '').trimEnd()
    if (!line) continue
    const fields = importFields(line.replace(/^(?:[-*•]\s+|\d+[.)、]\s+)/, ''))
    const [account, password, rawSeed] = fields.map((field) => field.trim())
    const seed = normalizeSeed(rawSeed)
    if (
      !account ||
      account.length > ACCOUNT_MAX_LENGTH ||
      /[\s\u0000-\u001f]/u.test(account) ||
      !password ||
      password.length > 1024 ||
      /\u0000/u.test(password) ||
      !decodeSeed(seed)
    ) {
      ignored++
      continue
    }
    if (cards.length >= ACCOUNT_CARD_BATCH_LIMIT) throw accountCardError('一次最多导入 5000 条有效卡密，请拆分批次')
    cards.push({ account, password, seed })
  }
  return { cards, ignored }
}

export function parseMailbox(value) {
  const invalid = () => accountCardError('请输入 邮箱----查看链接，链接须为 HTTP 或 HTTPS')
  if (typeof value !== 'string' || value.length > 4096) throw invalid()
  const match = /^([^\s@<>]+@[^\s@<>]+?)\s*-+\s*(https?:\/\/\S+)$/i.exec(value.trim())
  if (!match || /[\r\n]/.test(value.trim())) throw invalid()
  const [, email, link] = match
  if (email.length > 254 || !MAIL_DOMAIN.test(email.slice(email.indexOf('@') + 1))) throw invalid()
  let url
  try {
    url = new URL(link)
  } catch {
    throw invalid()
  }
  if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw invalid()
  return { email, url: url.href }
}
