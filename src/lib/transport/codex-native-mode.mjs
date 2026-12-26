/** Explicit opt-in; existing account records always retain their current backend. */
export const usesOfficialNativeCodex = (vm) => vm?.codex_backend === 'official_native'

