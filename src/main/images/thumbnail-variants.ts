import sharp from '../sharp'

// Smaller copies of stored thumbnails for grid tiles (see THUMBNAIL_WIDTHS in
// shared/thumbnail-url). They are made on request from the stored 640 px webp and kept in memory
// only: nothing is written to the database or to disk, so a restart or an error simply means the
// stored thumbnail is answered or a copy is made again.
//
// sharp runs on libuv's thread pool, so the event loop (Electron's main process, the server's
// request loop) only waits for the result. At most MAX_RUNNING copies are made at once, so a fast
// scroll through thousands of tiles cannot take every pool thread from file and database work.

export interface ThumbnailVariant {
  data: Buffer
  contentType: string
}

/** Copies kept, by total size. About 1,500 tiles of 256 px. */
const MAX_CACHE_BYTES = 48 * 1024 * 1024
const MAX_RUNNING = 2
const JPEG_QUALITY = 82
const WEBP_QUALITY = 82

const cache = new Map<string, ThumbnailVariant>()
let cacheBytes = 0
const pending = new Map<string, Promise<ThumbnailVariant | null>>()
/** Keys whose stored thumbnail is answered as is (already small, or the copy was not smaller) */
const asStored = new Set<string>()
const MAX_AS_STORED = 10_000
let running = 0
const waiting: (() => void)[] = []

/** A cached copy, most recently used last. The key must name the stored thumbnail's content. */
export function cachedThumbnailVariant(key: string): ThumbnailVariant | null {
  const hit = cache.get(key)
  if (!hit) return null
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

function remember(key: string, variant: ThumbnailVariant): void {
  if (variant.data.length > MAX_CACHE_BYTES / 8) return
  cache.set(key, variant)
  cacheBytes += variant.data.length
  for (const [oldest, value] of cache) {
    if (cacheBytes <= MAX_CACHE_BYTES) break
    cache.delete(oldest)
    cacheBytes -= value.data.length
  }
}

async function slot<T>(work: () => Promise<T>): Promise<T> {
  while (running >= MAX_RUNNING) await new Promise<void>((resolve) => waiting.push(resolve))
  running++
  try {
    return await work()
  } finally {
    running--
    waiting.shift()?.()
  }
}

/**
 * Scales a stored thumbnail down so its short side is at most `width` pixels. Opaque pictures
 * become JPEG (Chromium decodes it several times faster than webp), pictures with transparency
 * stay webp. Returns null when the stored thumbnail is already that small or cannot be read, and
 * the caller answers the stored thumbnail instead.
 */
async function scale(stored: Buffer, width: number): Promise<ThumbnailVariant | null> {
  const image = sharp(stored, { failOn: 'error' })
  const { width: w = 0, height: h = 0, hasAlpha } = await image.metadata()
  if (!w || !h || Math.min(w, h) <= width) return null
  const resized = image.resize(width, width, { fit: 'outside', withoutEnlargement: true })
  if (hasAlpha) {
    return {
      data: await resized.webp({ quality: WEBP_QUALITY }).toBuffer(),
      contentType: 'image/webp'
    }
  }
  return {
    data: await resized.jpeg({ quality: JPEG_QUALITY }).toBuffer(),
    contentType: 'image/jpeg'
  }
}

/**
 * The copy of `stored` for `width`, made once per key. Concurrent requests for the same key share
 * one job. Never rejects: on any error it resolves to null.
 */
export function thumbnailVariant(
  key: string,
  stored: Buffer,
  width: number
): Promise<ThumbnailVariant | null> {
  const hit = cachedThumbnailVariant(key)
  if (hit) return Promise.resolve(hit)
  if (asStored.has(key)) return Promise.resolve(null)
  const inflight = pending.get(key)
  if (inflight) return inflight
  const job = slot(() => scale(stored, width))
    .then((variant) => {
      if (variant && variant.data.length < stored.length) {
        remember(key, variant)
        return variant
      }
      if (asStored.size >= MAX_AS_STORED) asStored.clear()
      asStored.add(key)
      return null
    })
    .catch((error: unknown) => {
      console.warn('NAIS3: could not scale a thumbnail, answering the stored one:', error)
      if (asStored.size >= MAX_AS_STORED) asStored.clear()
      asStored.add(key)
      return null
    })
    .finally(() => pending.delete(key))
  pending.set(key, job)
  return job
}

/** Test hook: forget every cached copy. */
export function clearThumbnailVariants(): void {
  cache.clear()
  cacheBytes = 0
  asStored.clear()
}
