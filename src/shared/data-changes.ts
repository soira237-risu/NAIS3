/**
 * What another device changed (NAIS3 server only, src/server/http/data-changes.ts). Each open page
 * keeps its own copy of these; without being told, it would go on showing the old one and save it
 * over the change with its next edit.
 *
 * prompt = main prompt and parameters, the active prompt preset, and the presets themselves
 */
export type DataScope = 'prompt' | 'chars' | 'frags' | 'vibes' | 'crefs' | 'scenes' | 'casts'

export const DATA_CHANGED_EVENT = 'data:changed'
