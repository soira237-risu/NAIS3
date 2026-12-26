import { describe, expect, it } from 'vitest'
import { applyQueuePatch, type QueueBase } from '../src/shared/queue-patch'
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

function pending(id: string, sceneId?: number): QueueItemSummary {
  return { id, state: 'pending', request: sceneId === undefined ? {} : { sceneId } }
}

/** Follows a series of statuses as one patch stream, checking each step */
function follow(statuses: QueueStatus[]): { sizes: number[]; replaced: number } {
  const patches = new QueuePatches()
  const { snapshot } = patches.snapshot(statuses[0], false)
  let base: QueueBase | null = snapshot ? { seq: snapshot.seq, status: snapshot.status } : null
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
    expect(base?.status).toEqual(JSON.parse(JSON.stringify(next)))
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
    expect(opened.snapshot).toEqual({ seq: 1, status: first })
    expect(opened.patch).toBeUndefined()
    // Same items, newer delay: no patch, the new stream starts with the newer overview
    const delay = status([pending('a')], { delayMs: 900 })
    expect(patches.snapshot(delay, true)).toEqual({
      snapshot: { seq: 1, status: delay },
      patch: undefined
    })
    // Different items: the open streams get the change first, at the snapshot's number
    const changed = status([pending('a'), pending('b')])
    const later = patches.snapshot(changed, true)
    expect(later.patch).toEqual({ seq: 2, running: false, delayMs: 600, items: [pending('b')] })
    expect(later.snapshot).toEqual({ seq: 2, status: changed })
    // Without streams the change is only counted, and the next patch says it all
    expect(patches.change(status([]), false)).toBeUndefined()
    expect(patches.change(status([pending('c')]), true)).toEqual({
      seq: 4,
      running: false,
      delayMs: 600,
      items: [pending('c')],
      replace: true
    })
  })
})
