import { describe, expect, it } from 'vitest'
import { toMediaUrl } from '../src/shared/media-url'
import { applyQueuePatch, QueueDigest, type QueueBase } from '../src/shared/queue-patch'
import type { QueueItemSummary, QueueStatus } from '../src/shared/types'
import { QueuePatches } from '../src/server/http/queue-stream'

// The server's queue patches (server/http/queue-stream.ts) and the page's side of them
// (shared/queue-patch.ts): whatever the queue does, the page ends with the status the server had.

function status(items: QueueItemSummary[], extra: Partial<QueueStatus> = {}): QueueStatus {
  return {
    items,
    running: items.some((item) => item.state === 'generating'),
    delayMs: 600,
    ...extra
  }
}

/** The digest the page computes for these items */
const digest = (items: QueueItemSummary[]): string => new QueueDigest().of(items)

function pending(id: string, sceneId?: number): QueueItemSummary {
  return { id, state: 'pending', request: sceneId === undefined ? {} : { sceneId } }
}

/** Follows a series of statuses as one patch stream, checking each step */
function follow(statuses: QueueStatus[]): { sizes: number[]; replaced: number } {
  const patches = new QueuePatches()
  // The page keeps one digest cache for the life of its stream, as server-api.ts does
  const page = new QueueDigest()
  const { snapshot } = patches.snapshot(statuses[0], false)
  let base: QueueBase | null = snapshot ? { seq: snapshot.seq, status: snapshot.status } : null
  if (snapshot) expect(page.of(snapshot.status.items)).toBe(snapshot.digest)
  const sizes: number[] = []
  let replaced = 0
  for (const next of statuses.slice(1)) {
    const patch = patches.change(next, true)
    expect(patch).toBeDefined()
    // What the page gets has been through JSON
    const sent = JSON.parse(JSON.stringify(patch))
    sizes.push(JSON.stringify(patch).length)
    if (sent.replace) replaced++
    base = applyQueuePatch(base, sent)
    // The very status 'queue:changed' would have carried, key order and missing fields included
    expect(JSON.stringify(base?.status)).toBe(JSON.stringify(next))
    expect(sent.digest).toBeTypeOf('string')
    expect(page.of(base!.status.items)).toBe(sent.digest)
  }
  return { sizes, replaced }
}

describe('queue patches', () => {
  it('sends only what changed while a long batch runs', () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `item-${String(i).padStart(4, '0')}`)
    let items = ids.map((id) => pending(id, 7))
    const statuses = [status(items)]
    for (let i = 0; i < 60; i++) {
      items = items.map((item, k) => (k === i ? { ...item, state: 'generating' } : item))
      statuses.push(status(items))
      items = items.map((item, k) =>
        k === i ? { ...item, state: 'done', filePath: `/images/${item.id}.png` } : item
      )
      // The queue keeps the newest finished items only
      if (i >= 50) items = items.filter((item) => item.id !== ids[i - 50])
      statuses.push(status(items, { running: i < 59 }))
    }
    const full = JSON.stringify(statuses.at(-1)).length
    const { sizes, replaced } = follow(statuses)
    expect(replaced).toBe(0)
    expect(full).toBeGreaterThan(300_000)
    expect(Math.max(...sizes)).toBeLessThan(300)
  })

  it('says it all when items move, and when a patch would not be smaller', () => {
    const a = pending('a')
    const b = pending('b')
    const c = pending('c')
    const failed: QueueItemSummary = { ...a, state: 'failed', error: 'boom', retryable: true }
    const { replaced } = follow([
      status([a, b, c]),
      status([failed, b, c]),
      // queue:retry puts the item back at the end
      status([b, c, a]),
      // new items after the ones that stay
      status([b, c, a, pending('d'), pending('e')]),
      // a cancel that changes every item, and one that removes all of them
      status(['b', 'c', 'a', 'd', 'e'].map((id) => ({ ...pending(id), state: 'cancelled' }))),
      status([]),
      // from empty to a new batch, then held after a restart
      status([pending('f'), pending('g')]),
      status(
        [pending('f'), pending('g')].map((item) => ({ ...item, state: 'held' })),
        {
          hold: { cause: 'restart' }
        }
      ),
      // the hold goes away with nothing else changing
      status([pending('f'), pending('g')])
    ])
    expect(replaced).toBeGreaterThanOrEqual(3)
  })

  it('keeps the page in step through random changes', () => {
    let seed = 42
    const random = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return seed % n
    }
    const states = ['pending', 'generating', 'done', 'failed', 'cancelled', 'held'] as const
    let next = 0
    let items: QueueItemSummary[] = []
    const statuses = [status(items)]
    for (let step = 0; step < 400; step++) {
      const op = random(6)
      if (op === 0)
        items = [...items, ...Array.from({ length: random(5) + 1 }, () => pending(`n${next++}`))]
      else if (op === 1 && items.length > 0)
        items = items.filter((_, i) => i !== random(items.length))
      else if (op === 2 && items.length > 1) {
        const moved = items[random(items.length)]
        items = [...items.filter((item) => item !== moved), moved]
      } else if (op === 4 && items.length > 0) {
        // Fields that come and go, and fields set to undefined (JSON leaves both out)
        const at = random(items.length)
        items = items.map((item, i) =>
          i === at
            ? random(2) === 0
              ? { ...item, retrying: true, retryReason: undefined, error: undefined }
              : { ...item, retrying: undefined, filePath: `/out/${item.id}.png`, retryable: true }
            : item
        )
      } else if (items.length > 0) {
        const at = random(items.length)
        items = items.map((item, i) =>
          i === at
            ? { ...item, state: states[random(states.length)], ...(op === 3 ? { error: 'x' } : {}) }
            : item
        )
      }
      statuses.push(status(items, random(10) === 0 ? { delayMs: random(5000) } : {}))
    }
    follow(statuses)
  })

  it('needs the patch right before, unless the patch says it all', () => {
    const base: QueueBase = { seq: 4, status: status([pending('a')]) }
    expect(applyQueuePatch(base, { seq: 6, running: false, delayMs: 600 })).toBeNull()
    expect(applyQueuePatch(null, { seq: 5, running: false, delayMs: 600 })).toBeNull()
    expect(
      applyQueuePatch(null, { seq: 9, running: false, delayMs: 1, items: [], replace: true })
    ).toEqual({ seq: 9, status: { running: false, delayMs: 1, items: [] } })
    const next = applyQueuePatch(base, {
      seq: 5,
      running: true,
      delayMs: 600,
      items: [{ ...pending('a'), state: 'generating' }, pending('b')]
    })
    expect(next).toEqual({
      seq: 5,
      status: {
        running: true,
        delayMs: 600,
        items: [{ ...pending('a'), state: 'generating' }, pending('b')]
      }
    })
  })

  it('brings open streams up to a change that was not broadcast before a new one starts', () => {
    const patches = new QueuePatches()
    expect(patches.snapshot(undefined, false)).toEqual({ patch: undefined })
    const first = status([pending('a')])
    const opened = patches.snapshot(first, false)
    expect(opened.snapshot).toEqual({ seq: 1, status: first, digest: digest(first.items) })
    expect(opened.patch).toBeUndefined()
    // Same items, newer delay: no patch, the new stream starts with the newer overview
    const delay = status([pending('a')], { delayMs: 900 })
    expect(patches.snapshot(delay, true)).toEqual({
      snapshot: { seq: 1, status: delay, digest: digest(delay.items) },
      patch: undefined
    })
    // Different items: the open streams get the change first, at the snapshot's number
    const changed = status([pending('a'), pending('b')])
    const later = patches.snapshot(changed, true)
    expect(later.patch).toEqual({
      seq: 2,
      running: false,
      delayMs: 600,
      items: [pending('b')],
      digest: digest(changed.items)
    })
    expect(later.snapshot).toEqual({ seq: 2, status: changed, digest: digest(changed.items) })
    // Without streams the change is only counted, and the next patch says it all
    expect(patches.change(status([]), false)).toBeUndefined()
    expect(patches.change(status([pending('c')]), true)).toEqual({
      seq: 4,
      running: false,
      delayMs: 600,
      items: [pending('c')],
      replace: true,
      digest: digest([pending('c')])
    })
  })

  it('tells a page whose status went wrong, on the next patch', () => {
    const items = ['a', 'b', 'c'].map((id) => pending(id))
    const generating = status([{ ...items[0], state: 'generating' }, items[1], items[2]])
    // Pages whose copy went wrong in ways no seq number shows, each then given the same patch
    const wrong = [
      [{ ...items[0], state: 'done' }, items[2]], // an item lost, another in the wrong state
      [items[1], items[0], items[2]], // the same items in another order
      [items[0], { ...items[1], error: 'x' }, items[2]] // one field more
    ]
    for (const copy of wrong) {
      const patches = new QueuePatches()
      const { snapshot } = patches.snapshot(status(items), false)
      const patch = JSON.parse(JSON.stringify(patches.change(generating, true)))
      const next = applyQueuePatch({ seq: snapshot!.seq, status: status(copy) }, patch)
      expect(next).not.toBeNull()
      expect(new QueueDigest().of(next!.status.items)).not.toBe(patch.digest)
      // The page that had it right agrees
      const right = applyQueuePatch({ seq: snapshot!.seq, status: snapshot!.status }, patch)
      expect(new QueueDigest().of(right!.status.items)).toBe(patch.digest)
    }
  })

  it('agrees with the page on items whose strings the page rewrites (image URLs)', () => {
    const items: QueueItemSummary[] = [
      { ...pending('a'), state: 'done', filePath: 'nais-image://local/?path=%2Fx.png' },
      { ...pending('b'), state: 'failed', error: 'see nais-image://local/ later' }
    ]
    const { snapshot } = new QueuePatches().snapshot(status(items), false)
    const read = JSON.parse(JSON.stringify(snapshot), (_key, value: unknown) =>
      typeof value === 'string' ? toMediaUrl(value) : value
    )
    expect(read.status.items[0].filePath).toBe('/media?path=%2Fx.png')
    expect(new QueueDigest().of(read.status.items)).toBe(snapshot!.digest)
  })

  it('costs little at 5,000 items', () => {
    const ids = Array.from(
      { length: 5000 },
      (_, i) => `0b7c9a1e-4d2f-4c55-9a7e-${String(i).padStart(12, '0')}`
    )
    let items = ids.map((id) => pending(id, 7))
    const patches = new QueuePatches()
    const page = new QueueDigest()
    const { snapshot } = patches.snapshot(status(items), false)
    let base: QueueBase | null = { seq: snapshot!.seq, status: snapshot!.status }
    page.of(base.status.items)
    const pageMs: number[] = []
    for (let i = 0; i < 40; i++) {
      items = items.map((item, k) =>
        k === i >> 1 ? { ...item, state: i % 2 ? 'done' : 'generating' } : item
      )
      const patch = JSON.parse(JSON.stringify(patches.change(status(items), true)))
      base = applyQueuePatch(base, patch)
      const start = performance.now()
      const digest = page.of(base!.status.items)
      pageMs.push(performance.now() - start)
      expect(digest).toBe(patch.digest)
    }
    pageMs.sort((x, y) => x - y)
    // The page hashes only the item that changed; the rest is a lookup per item (~0.1 ms here).
    // The bound only catches a page that hashes every item again (several ms).
    expect(pageMs[pageMs.length >> 1]).toBeLessThan(5)
  })
})
