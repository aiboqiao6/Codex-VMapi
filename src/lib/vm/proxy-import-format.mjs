/** Shared by browser and server; never interpret YAML keys as SOCKS hostnames. */
export function normalizeProxyImportText(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/^\uFEFF/, '').trim()
  const fence = text.match(/^```(?:yaml|yml|json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/i)
  return fence ? fence[1].trim() : text
}

export function detectProxyImportFormat(value, fallback = 'lines') {
  const text = normalizeProxyImportText(value)
  if (/^\{/.test(text) || /^\[\s*(?:\{|\]|$)/.test(text)) return 'yaml'
  // Require a YAML mapping separator, or a recognized key. IPv6 and vendor
  // credential lines have colons too and must retain their original meaning.
  if (
    /^\s*(?:-\s+)?(?:[\w-]+:\s|(?:proxies|proxy-providers|proxy-groups|mixed-port|socks-port|listeners|rules|dns|tun|name|type|server|port):\s*$|\{)/m.test(
      text,
    )
  )
    return 'yaml'
  return fallback === 'yaml' ? 'yaml' : 'lines'
}
