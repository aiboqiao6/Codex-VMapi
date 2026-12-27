export function distroVersionFromPretty(pretty) {
  const m = String(pretty || '').match(/(\d+(?:\.\d+){0,2})/)
  return m ? m[1] : ''
}
