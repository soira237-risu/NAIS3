import type { QueueItemSummary, QueueStatus } from '../../shared/types'
import {
  foldQueueDigest,
  queueItemHash,
  type QueuePatchFrame,
  type QueueSnapshotFrame
} from '../../shared/queue-patch'

// Turns each 'queue:changed' into a patch against the one before (see shared/queue-patch.ts).
// Every stream that takes patches got every change since its snapshot, so one numbering serves all.

interface Encoded {
  ids: string[]
  json: Map<string, string>
  /** queueItemHash() per item */
  hashes: Map<string, number>
  /** foldQueueDigest() of all items, sent with every frame so the page can check what it rebuilt */
  digest: string
}

/** Patch frames are about this much bigger than the JSON of the items in them */
const ID_OVERHEAD = 3

export class QueuePatches {
  private seq = 0
  private status: QueueStatus | undefined
  /** `status` as JSON per item; kept only while some stream takes patches */
  private encoded: Encoded | null = null

  /** The last status seen, if any */
  get current(): QueueStatus | undefined {
    return this.status
  }

  /**
   * Records a new status. Returns the patch for streams that have the previous one, or nothing
   * when `track` is false (no stream takes patches; the next snapshot starts from this status).
   */
  change(status: QueueStatus, track: boolean): QueuePatchFrame | undefined {
    this.seq++
    const before = this.encoded
    this.status = status
    this.encoded = null
    if (!track) return undefined
    const after = encode(status, before)
    this.encoded = after
    return before
      ? diff(this.seq, before, after, status)
      : replaceAll(this.seq, status, after.digest)
  }

  /** `patch` as a frame that does not need the status before it (for a stream without one) */
  whole(patch: QueuePatchFrame): QueuePatchFrame {
    return patch.replace || !this.status ? patch : replaceAll(patch.seq, this.status, patch.digest)
  }

  /**
   * The frame a new stream starts from. `latest` is the queue as it is now: if it differs from the
   * last status seen (a change that was not broadcast), the change is recorded first and its patch
   * returned for the streams that are already open.
   */
  snapshot(
    latest: QueueStatus | undefined,
    track: boolean
  ): {
    snapshot?: QueueSnapshotFrame
    patch?: QueuePatchFrame
  } {
    let patch: QueuePatchFrame | undefined
    if (latest && latest !== this.status) {
      const before = this.encoded ?? (this.status ? encode(this.status) : null)
      const after = encode(latest, before)
      if (!before || !sameItems(before, after)) {
        patch = this.change(latest, track)
      } else {
        // Same items: only the overview (delay, hold) may be newer, and every patch carries it
        this.status = latest
        this.encoded = after
      }
    }
    if (this.status && !this.encoded) this.encoded = encode(this.status)
    const snapshot: QueueSnapshotFrame | undefined =
      this.status && this.encoded
        ? { seq: this.seq, status: this.status, digest: this.encoded.digest }
        : undefined
    return { ...(snapshot ? { snapshot } : {}), patch }
  }
}

/** `status` as JSON per item; hashes of items whose JSON is the same as in `before` are reused */
function encode(status: QueueStatus, before?: Encoded | null): Encoded {
  const ids: string[] = []
  const json = new Map<string, string>()
  const hashes = new Map<string, number>()
  const order = new Uint32Array(status.items.length)
  status.items.forEach((item, i) => {
    const text = JSON.stringify(item)
    const hash =
      before?.json.get(item.id) === text
        ? (before.hashes.get(item.id) as number)
        : queueItemHash(item, text)
    ids.push(item.id)
    json.set(item.id, text)
    hashes.set(item.id, hash)
    order[i] = hash
  })
  return { ids, json, hashes, digest: foldQueueDigest(order) }
}

function sameItems(a: Encoded, b: Encoded): boolean {
  if (a.ids.length !== b.ids.length) return false
  for (let i = 0; i < a.ids.length; i++) {
    const id = a.ids[i]
    if (b.ids[i] !== id || a.json.get(id) !== b.json.get(id)) return false
  }
  return true
}

function overviewOf(status: QueueStatus): Omit<QueueStatus, 'items'> {
  const overview: Partial<QueueStatus> = { ...status }
  delete overview.items
  return overview as Omit<QueueStatus, 'items'>
}

function replaceAll(seq: number, status: QueueStatus, digest?: string): QueuePatchFrame {
  return {
    seq,
    ...overviewOf(status),
    items: status.items,
    replace: true,
    ...(digest ? { digest } : {})
  }
}

/**
 * The patch from `before` to `after`, or every item when the order changed in a way a patch
 * cannot say (items that stay keep their order, new items come after them) or it would be larger.
 */
function diff(seq: number, before: Encoded, after: Encoded, status: QueueStatus): QueuePatchFrame {
  const removed = before.ids.filter((id) => !after.json.has(id))
  const gone = new Set(removed)
  const items: QueueItemSummary[] = []
  let patchBytes = 0
  let fullBytes = 0
  let old = 0
  let added = false
  for (const item of status.items) {
    const json = after.json.get(item.id) as string
    fullBytes += json.length + 1
    const previous = before.json.get(item.id)
    if (previous === undefined) {
      added = true
    } else {
      while (gone.has(before.ids[old])) old++
      // An item that was there before after a new one, or one that moved: say it all
      if (added || before.ids[old] !== item.id) return replaceAll(seq, status, after.digest)
      old++
      if (previous === json) continue
    }
    items.push(item)
    patchBytes += json.length + 1
  }
  for (const id of removed) patchBytes += id.length + ID_OVERHEAD
  if (patchBytes >= fullBytes) return replaceAll(seq, status, after.digest)
  return {
    seq,
    ...overviewOf(status),
    ...(items.length > 0 ? { items } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    digest: after.digest
  }
}
