import { createHash } from 'node:crypto'
import { THUMB_REF_PREFIX, THUMB_REFS_HEADER } from '../../shared/server-protocol'

// Thumbnail references for the card lists.
//
// chars:list, vibes:list and crefs:list return every card's thumbnail inline as base64 webp
// (about 13 KB each). With a thousand character cards that is 17 MB on every page load, sent
// again although nothing changed. The renderer wants those base64 strings (it builds data: URLs
// from them), so the web client keeps them in the browser (server-client/thumb-cache.ts) and the
// server sends only a fingerprint for each:
//
//   1. The client asks for the list with `x-nais-thumb-refs: 1`. The answer carries
//      `nais-thumb:<hash>` in place of each thumbnail and the same header back.
//   2. The client fills in the thumbnails it has kept and asks POST /api/thumbs
//      { channel, hashes } for the rest. The server reads the list again and answers
//      { thumbs: { hash: base64 } } for the hashes it still has.
//
// The server keeps nothing between the two requests. A thumbnail that changed in between is
// simply not found, and the client falls back to the plain list.

export { THUMB_REF_PREFIX, THUMB_REFS_HEADER }
export const THUMB_CHANNELS: ReadonlySet<string> = new Set([
  'chars:list',
  'vibes:list',
  'crefs:list'
])
/** Thumbnails shorter than a reference plus its lookup are left inline. */
const MIN_INLINE_LENGTH = 256
const HASH = /^[0-9a-f]{32}$/
export const MAX_THUMB_HASHES = 20_000

export function isThumbHash(value: unknown): value is string {
  return typeof value === 'string' && HASH.test(value)
}

/** 128 bits of SHA-256 over the base64 text: the identity of one thumbnail's bytes. */
export function thumbHash(base64: string): string {
  return createHash('sha256').update(base64).digest('hex').slice(0, 32)
}

type Card = { thumbnail?: unknown } & Record<string, unknown>

function cards(result: unknown): Card[] | null {
  const items = (result as { items?: unknown } | null)?.items
  return Array.isArray(items) ? (items as Card[]) : null
}

function referable(card: Card): card is Card & { thumbnail: string } {
  return typeof card?.thumbnail === 'string' && card.thumbnail.length >= MIN_INLINE_LENGTH
}

/**
 * The list with each large thumbnail replaced by its reference. Returns the result unchanged when
 * it is not shaped like a card list ({ items: [...] }).
 */
export function withThumbRefs(result: unknown): { result: unknown; refs: number } {
  const list = cards(result)
  if (!list) return { result, refs: 0 }
  let refs = 0
  const items = list.map((card) => {
    if (!referable(card)) return card
    refs++
    return { ...card, thumbnail: `${THUMB_REF_PREFIX}${thumbHash(card.thumbnail)}` }
  })
  return { result: { ...(result as object), items }, refs }
}

/** The thumbnails of `result` whose hash is in `wanted`, by hash. */
export function pickThumbs(result: unknown, wanted: ReadonlySet<string>): Record<string, string> {
  const found: Record<string, string> = {}
  for (const card of cards(result) ?? []) {
    if (!referable(card)) continue
    const hash = thumbHash(card.thumbnail)
    if (wanted.has(hash)) found[hash] = card.thumbnail
  }
  return found
}
