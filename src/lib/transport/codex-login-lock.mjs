const active = new Set()
const key = (root, id) => `${root}\0${id}`
export const codexLoginActive = (root, id) => active.has(key(root, id))
export function claimCodexLogin(root, id) {
  if (codexLoginActive(root, id)) return false
  active.add(key(root, id))
  return true
}
export const releaseCodexLogin = (root, id) => active.delete(key(root, id))
