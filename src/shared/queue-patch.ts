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

/** `?queue=patch` on /api/events */
export const QUEUE_PATCH_PARAM = 'queue'
export const QUEUE_PATCH_VALUE = 'patch'
export const QUEUE_SNAPSHOT_EVENT = 'queue:snapshot'
export const QUEUE_PATCH_EVENT = 'queue:patch'

export interface QueueSnapshotFrame {
  seq: number
  status: QueueStatus
}

export type QueuePatchFrame = Omit<QueueStatus, 'items'> & {
  seq: number
  /** Changed and new items in queue order; every item when `replace` is set */
  items?: QueueItemSummary[]
  removed?: string[]
  replace?: true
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
  const { seq, items = [], removed = [], replace, ...overview } = patch
  if (replace) return { seq, status: { ...overview, items } }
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
  return { seq, status: { ...overview, items: next } }
}
