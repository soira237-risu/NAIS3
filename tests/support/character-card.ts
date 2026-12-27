import type { CharacterCard } from '../../src/shared/types'

/** A character card named after its id, at the centre, outside any folder. */
export function character(id: number, prompt: string, enabled = false): CharacterCard {
  return {
    id,
    name: `Character ${id}`,
    prompt,
    negativePrompt: '',
    thumbnail: '',
    enabled,
    center: { x: 0.5, y: 0.5 },
    folderId: null
  }
}
