import { NAIS_IMAGE_PREFIX, toMediaUrl } from './media-url'
import type { QueueItemSummary, QueueStatus } from './types'

// The queue status on the server's event stream as changes instead of the whole list.
//
// 'queue:changed' carries every queue item, and it is sent about twice per image: with thousands
// of images queued that is hundreds of KB per image for each open web page, more than a phone link
// carries. A page that asks for it (`/api/events?queue=patch`) gets instead:
//
//   queue:snapshot  { seq, status }   first, when its stream opens: the status as it is now
//   queue:patch     { seq, ... }      on every change after that, numbered seq + 1, seq + 2, …
//
// A patch has the status without `items`, plus the items that changed or are new (`items`, in
// queue order) and the ids of the items that are gone (`removed`). Items that stay keep their
// place and new ones come last; when a change does not fit that (an item queued again moves to the
// end) or the patch would not be smaller, the patch carries every item with `replace: true`.
// The page rebuilds the full status and hands it to its listeners as 'queue:changed', so nothing
// that reads the queue changes. Desktop windows and older pages still get 'queue:changed'.
//
// Every frame also carries `digest`, a short fingerprint of all items after it (count, and a hash
// of each item's JSON in queue order). The page computes it for the status it rebuilt; if the two
// ever differ, the page drops what it has and opens a new stream, as it does for a missed patch;
// if that happens again soon after, or a snapshot does not match its own digest, the page asks for
// the whole status ('queue:changed') from then on.

/** `?queue=patch` on /api/events */
export const QUEUE_PATCH_PARAM = 'queue'
export const QUEUE_PATCH_VALUE = 'patch'
export const QUEUE_SNAPSHOT_EVENT = 'queue:snapshot'
export const QUEUE_PATCH_EVENT = 'queue:patch'

export interface QueueSnapshotFrame {
  seq: number
  status: QueueStatus
  /** queueDigest() of `status.items` (absent from servers before it was added) */
  digest?: string
}

export type QueuePatchFrame = Omit<QueueStatus, 'items'> & {
  seq: number
  /** Changed and new items in queue order; every item when `replace` is set */
  items?: QueueItemSummary[]
  removed?: string[]
  replace?: true
  /** queueDigest() of the items after this patch */
  digest?: string
}

/** What a page keeps to apply the next patch to */
export interface QueueBase {
  seq: number
  status: QueueStatus
}

/**
 * The status after `patch`, or null when the patch does not follow `base` (the page must start
 * over from a new snapshot). A patch with `replace` needs no base. Items that did not change are
 * the same objects as in `base`.
 */
export function applyQueuePatch(base: QueueBase | null, patch: QueuePatchFrame): QueueBase | null {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- digest is not part of the status
  const { seq, items = [], removed = [], replace, digest, ...overview } = patch
  // Same key order as the status the server has (items first), like 'queue:changed' carried it
  if (replace) return { seq, status: { items, ...overview } }
  if (!base || seq !== base.seq + 1) return null
  const changed = new Map(items.map((item) => [item.id, item]))
  const gone = new Set(removed)
  const next: QueueItemSummary[] = []
  for (const item of base.status.items) {
    if (gone.has(item.id)) continue
    const update = changed.get(item.id)
    if (update) changed.delete(item.id)
    next.push(update ?? item)
  }
  for (const item of changed.values()) next.push(item)
  return { seq, status: { items: next, ...overview } }
}

// The digest. Each item's hash is FNV-1a over its JSON; the digest folds those in queue order and
// adds the count. Both sides hash an item only when it is new or changed (the server reuses the
// hash while an item's JSON stays the same, the page while it keeps the same object).

/** FNV-1a (32 bit) over the UTF-16 code units of `text` */
function hashText(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * The hash of one item. `json` is JSON.stringify(item) when the caller has it. The page reads
 * image URLs rewritten (parseServerJson), so strings are hashed as it reads them; the server's
 * items have no such URLs, but if one did, both sides would still agree.
 */
export function queueItemHash(item: QueueItemSummary, json = JSON.stringify(item)): number {
  if (json.includes(NAIS_IMAGE_PREFIX)) {
    json = JSON.stringify(item, (_key, value: unknown) =>
      typeof value === 'string' ? toMediaUrl(value) : value
    )
  }
  return hashText(json)
}

/** The digest of items whose hashes are `hashes`, in queue order */
export function foldQueueDigest(hashes: ArrayLike<number>): string {
  let hash = 0x811c9dc5 ^ hashes.length
  for (let i = 0; i < hashes.length; i++) {
    hash = Math.imul(hash ^ hashes[i], 0x01000193)
    hash ^= hash >>> 15
  }
  return `${hashes.length}.${(hash >>> 0).toString(36)}`
}

/** The page's side of the digest: remembers the hash of each item object it has seen */
export class QueueDigest {
  private hashes = new WeakMap<QueueItemSummary, number>()

  of(items: readonly QueueItemSummary[]): string {
    const hashes = new Uint32Array(items.length)
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      let hash = this.hashes.get(item)
      if (hash === undefined) {
        hash = queueItemHash(item)
        this.hashes.set(item, hash)
      }
      hashes[i] = hash
    }
    return foldQueueDigest(hashes)
  }
}
