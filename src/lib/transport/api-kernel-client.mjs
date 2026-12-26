// Historical record readers still use the bounded JSON parser.
const MAX_BODY = 64 * 1024 * 1024

export { forwardProviderHttp as forwardApi } from './provider-http.mjs'

export async function readApiJson(stream, limit = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const c of stream) {
    size += c.length
    if (size > limit) throw new Error('api kernel body too large')
    chunks.push(c)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}
