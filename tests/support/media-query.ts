import { vi } from 'vitest'
import { COMPACT_QUERY } from '../../src/renderer/src/lib/compact'

/** Stubs matchMedia so that only `query` can match, and it matches when `matches` is true. */
export function stubMediaQuery(query: string, matches: boolean): void {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: media === query ? matches : false,
    media,
    addEventListener: () => {},
    removeEventListener: () => {}
  }))
}

/** A phone-width (compact) screen or a wide one. */
export function stubWidth(compact: boolean): void {
  stubMediaQuery(COMPACT_QUERY, compact)
}
