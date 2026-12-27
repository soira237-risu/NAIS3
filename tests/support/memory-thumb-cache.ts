import type { ThumbCache } from '../../src/renderer/src/server-client/thumb-cache'

/** An in-memory ThumbCache for tests (the app itself only uses the IndexedDB one). */
export function createMemoryThumbCache(): ThumbCache & { size(): number } {
  const store = new Map<string, Map<string, string>>()
  const of = (channel: string): Map<string, string> => {
    let map = store.get(channel)
    if (!map) store.set(channel, (map = new Map()))
    return map
  }
  return {
    async get(channel, hashes) {
      const map = of(channel)
      const found = new Map<string, string>()
      for (const hash of hashes) {
        const value = map.get(hash)
        if (value !== undefined) found.set(hash, value)
      }
      return found
    },
    async put(channel, entries) {
      const map = of(channel)
      for (const [hash, value] of entries) map.set(hash, value)
    },
    async retain(channel, hashes) {
      const map = of(channel)
      for (const hash of [...map.keys()]) if (!hashes.has(hash)) map.delete(hash)
    },
    size: () => [...store.values()].reduce((total, map) => total + map.size, 0)
  }
}
