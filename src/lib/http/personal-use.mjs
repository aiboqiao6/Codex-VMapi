// Match explicit product identifiers only. Do not inspect prompts, tokens or arbitrary header values.
const relay = /(?:^|[^a-z0-9])(?:cc[-_ ]?manju(?:[-_ ]?api)?|sub[-_ ]?2[-_ ]?api|new[-_ ]?api)(?=$|[^a-z0-9])/i
const productHeaders = new Set(['user-agent', 'x-client-name', 'x-app-name', 'x-client', 'originator', 'via'])
const relayHeader = /^(?:x-)?(?:cc-?manju(?:-?api)?|sub-?2-?api|new-?api)(?:-|$)/i

export function isRelayRequest(headers) {
  if (!headers || typeof headers !== 'object') return false
  for (const [name, raw] of Object.entries(headers)) {
    if (relayHeader.test(name)) return true
    if (!productHeaders.has(name.toLowerCase())) continue
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (typeof value === 'string' && relay.test(value)) return true
    }
  }
  return false
}
