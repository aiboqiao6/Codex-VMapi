import { isGptSeriesId } from './gpt-ids.mjs'
import { listGptPolicyModels, listImageToolModels } from './gpt-model-policy.mjs'

function listGptPublicModels() {
  try {
    return listGptPolicyModels().map((m) => ({
      id: m.id,
      object: 'model',
      type: 'model',
      display_name: m.display_name || m.label || m.id,
      owned_by: 'openai',
      family: 'codex',
      enabled: m.enabled !== false,
      source: 'gpt-model-policy',
    }))
  } catch {
    return []
  }
}

/** Enabled GPT image models, listed like OpenAI's own /v1/models so clients can find them. */
function listImagePublicModels() {
  try {
    return listImageToolModels()
      .filter((m) => m.enabled)
      .map((m) => ({
        id: m.id,
        object: 'model',
        type: 'model',
        display_name: m.display_name,
        owned_by: 'openai',
        family: 'gpt-image',
        enabled: true,
        source: 'gpt-model-policy',
      }))
  } catch {
    return []
  }
}

export function gatewayModelCatalog({ groupType = 'all' } = {}) {
  const data = ['all', 'openai'].includes(groupType) ? [...listGptPublicModels(), ...listImagePublicModels()] : []
  return { object: 'list', data, source: 'gpt-model-policy' }
}

export function isCodexCatalogModel(id) {
  return isGptSeriesId(id)
}
