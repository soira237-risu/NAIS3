// Card thumbnails kept in the browser, so the card lists (chars:list, vibes:list, crefs:list) do
// not bring every thumbnail again on each page load. The server answers those lists with
// `nais-thumb:<hash>` in place of each thumbnail when asked (src/server/http/thumb-refs.ts); this
// file puts the base64 back, from IndexedDB or, for the ones not kept yet, from POST /api/thumbs.
// The renderer receives the same answer as without it.

/** Must match src/server/http/thumb-refs.ts */
export const THUMB_REFS_HEADER = 'x-nais-thumb-refs'
export const THUMB_REF_PREFIX = 'nais-thumb:'
export const THUMB_CHANNELS: ReadonlySet<string> = new Set([
  'chars:list',
  'vibes:list',
  'crefs:list'
])

export interface ThumbCache {
  /** Kept thumbnails of `channel` among `hashes`, by hash. */
  get(channel: string, hashes: string[]): Promise<Map<string, string>>
  put(channel: string, entries: [hash: string, base64: string][]): Promise<void>
  /** Forgets this channel's thumbnails that are not in `hashes` (cards deleted or re-pictured). */
  retain(channel: string, hashes: ReadonlySet<string>): Promise<void>
}

export type FetchThumbs = (channel: string, hashes: string[]) => Promise<Record<string, string>>

/** Thrown when a reference cannot be resolved; the caller asks for the plain list instead. */
export class ThumbRefsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ThumbRefsError'
  }
}

type Card = { thumbnail?: unknown } & Record<string, unknown>

function refOf(card: Card): string | null {
  const value = card?.thumbnail
  return typeof value === 'string' && value.startsWith(THUMB_REF_PREFIX)
    ? value.slice(THUMB_REF_PREFIX.length)
    : null
}

/**
 * Replaces each `nais-thumb:<hash>` in `result.items[].thumbnail` with the kept base64, fetching
 * what is missing and keeping it for next time. Throws ThumbRefsError when a thumbnail cannot be
 * found anywhere (it changed between the two requests).
 */
export async function resolveThumbRefs(
  channel: string,
  result: unknown,
  cache: ThumbCache,
  fetchThumbs: FetchThumbs
): Promise<unknown> {
  const items = (result as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return result
  const hashes = new Set<string>()
  for (const card of items as Card[]) {
    const hash = refOf(card)
    if (hash) hashes.add(hash)
  }
  if (hashes.size === 0) return result

  const wanted = [...hashes]
  const known = await cache.get(channel, wanted)
  const missing = wanted.filter((hash) => !known.has(hash))
  if (missing.length > 0) {
    const fetched = await fetchThumbs(channel, missing)
    const fresh: [string, string][] = []
    for (const hash of missing) {
      const base64 = fetched[hash]
      if (typeof base64 !== 'string') throw new ThumbRefsError(`thumbnail ${hash} is gone`)
      known.set(hash, base64)
      fresh.push([hash, base64])
    }
    await cache.put(channel, fresh)
  }
  // Housekeeping only: a failure here must not lose the answer
  void cache.retain(channel, hashes).catch((error: unknown) => {
    console.warn('nais thumbnail cache: could not forget old thumbnails:', error)
  })

  return {
    ...(result as object),
    items: (items as Card[]).map((card) => {
      const hash = refOf(card)
      return hash ? { ...card, thumbnail: known.get(hash) } : card
    })
  }
}

/** A cache in memory: for tests, and for browsers without IndexedDB it is not used at all. */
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

const DB_NAME = 'nais3-thumbs'
const STORE = 'thumbs'

type Row = { key: string; channel: string; hash: string; data: string }

function promised<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error ?? new Error('transaction aborted'))
  })
}

/**
 * The browser's IndexedDB (one database per site, so per server address). Returns null when the
 * browser offers none or refuses to open it (some private modes); the client then asks for the
 * lists with their thumbnails inline, as before.
 */
export async function openIndexedDbThumbCache(
  factory: IDBFactory | undefined = globalThis.indexedDB
): Promise<ThumbCache | null> {
  if (!factory) return null
  let db: IDBDatabase
  try {
    const request = factory.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: 'key' })
      store.createIndex('channel', 'channel')
    }
    db = await promised(request)
  } catch (error) {
    console.warn('nais thumbnail cache unavailable:', error)
    return null
  }
  const key = (channel: string, hash: string): string => `${channel}|${hash}`
  return {
    async get(channel, hashes) {
      const transaction = db.transaction(STORE, 'readonly')
      const store = transaction.objectStore(STORE)
      const rows = await Promise.all(
        hashes.map((hash) => promised(store.get(key(channel, hash)) as IDBRequest<Row | undefined>))
      )
      const found = new Map<string, string>()
      for (const row of rows) if (row) found.set(row.hash, row.data)
      return found
    },
    async put(channel, entries) {
      if (entries.length === 0) return
      const transaction = db.transaction(STORE, 'readwrite')
      const store = transaction.objectStore(STORE)
      for (const [hash, data] of entries) {
        store.put({ key: key(channel, hash), channel, hash, data } satisfies Row)
      }
      await finished(transaction)
    },
    async retain(channel, hashes) {
      const transaction = db.transaction(STORE, 'readwrite')
      const index = transaction.objectStore(STORE).index('channel')
      const stale = (await promised(index.getAllKeys(IDBKeyRange.only(channel)))) as string[]
      const store = transaction.objectStore(STORE)
      for (const storedKey of stale) {
        const hash = storedKey.slice(channel.length + 1)
        if (!hashes.has(hash)) store.delete(storedKey)
      }
      await finished(transaction)
    }
  }
}
