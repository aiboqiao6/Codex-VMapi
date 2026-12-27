export function canonicalAllowedModelId(id: string) {
  return String(id)
    .trim()
}

/** Match dated aliases without treating a point release as its parent model. */
export function matchesAllowedModel(modelId: string, entry: string) {
  const model = canonicalAllowedModelId(modelId).toLowerCase()
  const allowed = canonicalAllowedModelId(entry).toLowerCase()
  if (model === allowed) return true
  return model.startsWith(`${allowed}-`) || allowed.startsWith(`${model}-`)
}

export function toggleAllowedModel(
  current: string[],
  id: string,
  checked: boolean
) {
  const target = canonicalAllowedModelId(id)
  const next = [...new Set(current.map(canonicalAllowedModelId))]
  if (checked) return next.includes(target) ? next : [...next, target]
  return next.filter((entry) => entry.toLowerCase() !== target.toLowerCase())
}
