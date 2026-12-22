import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyFailure, RetryBudget } from '../src/main/queue/failure-policy'
import { GenerationQueue, type GenerationContext } from '../src/main/queue/generation-queue'
import type { GenerationRequest, QueueHalt, QueueItem } from '../src/shared/types'

const REQ = { seed: 1 } as GenerationRequest

const failure = (message: string, shape: Record<string, unknown>): Error =>
  Object.assign(new Error(message), shape)
const offline = (): Error => failure('no connection', { delivery: 'unsent' })
const cutOff = (): Error => failure('cut off', { delivery: 'unknown' })

/** A queue with its events recorded */
function setup(generate: ConstructorParameters<typeof GenerationQueue>[0]): {
  queue: GenerationQueue
  halted: QueueHalt[]
  cancelled: string[]
  released: string[]
} {
  const queue = new GenerationQueue(generate)
  queue.setDelayMs(0)
  const halted: QueueHalt[] = []
  const cancelled: string[] = []
  const released: string[] = []
  queue.on('halted', (halt: QueueHalt) => halted.push(halt))
  queue.on('cancelled', (items: QueueItem[]) => cancelled.push(...items.map((i) => i.id)))
  queue.on('released', (items: QueueItem[]) => released.push(...items.map((i) => i.id)))
  return { queue, halted, cancelled, released }
}

const states = (queue: GenerationQueue): string[] => queue.status().items.map((i) => i.state)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('classifyFailure', () => {
  it.each([
    [failure('guard', { haltQueue: true }), 'halt'],
    [failure('401', { status: 401 }), 'halt'],
    [failure('402', { status: 402 }), 'halt'],
    [failure('403', { status: 403 }), 'halt'],
    [offline(), 'halt'],
    [cutOff(), 'service'],
    [failure('503', { status: 503 }), 'service'],
    [failure('429', { status: 429 }), 'service'],
    [failure('400', { status: 400 }), 'request'],
    [new Error('local problem'), 'request'],
    ['a string', 'request'],
    [null, 'request']
  ])('%s → %s', (error, kind) => {
    expect(classifyFailure(error)).toBe(kind)
  })

  it('never offers a retry for a request NovelAI may have received', () => {
    expect(new RetryBudget().next(cutOff())).toBeNull()
  })

  it('counts waiting for a connection apart from a busy server', () => {
    const budget = new RetryBudget()
    for (let i = 0; i < 8; i++) expect(budget.next(offline())?.reason).toBe('offline')
    expect(budget.next(offline())).toBeNull()
    expect(budget.next(failure('503', { status: 503 }))?.reason).toBe('busy')
  })
})

describe('queue: no connection', () => {
  it('waits, tells why, and finishes every image once the connection is back', async () => {
    let calls = 0
    const { queue, halted } = setup(async () => {
      if (++calls <= 4) throw offline()
      return '/img.png'
    })
    const reasons: unknown[] = []
    queue.on('changed', (s) => reasons.push(s.items[0]?.retryReason))
    queue.enqueue(REQ, 3)
    await vi.runAllTimersAsync()

    expect(calls).toBe(4 + 3)
    expect(states(queue)).toEqual(['done', 'done', 'done'])
    expect(reasons).toContain('offline')
    expect(queue.status().items[0]).not.toHaveProperty('retryReason')
    expect(halted).toEqual([])
  })

  it('stops after about two minutes and holds everything instead of failing it', async () => {
    let calls = 0
    const started = Date.now()
    const { queue, halted, cancelled } = setup(async () => {
      calls++
      throw offline()
    })
    queue.enqueue(REQ, 20)
    await vi.runAllTimersAsync()

    expect(calls).toBe(9)
    expect(Date.now() - started).toBeGreaterThan(100_000)
    expect(Date.now() - started).toBeLessThan(150_000)
    expect(halted).toEqual([{ reason: 'no connection', stopped: 0, held: 20 }])
    expect(cancelled).toEqual([])
    expect(new Set(states(queue))).toEqual(new Set(['held']))
  })
})

describe('queue: account problems', () => {
  it.each([401, 402, 403])('HTTP %i sends one request and stops the rest', async (status) => {
    let calls = 0
    const { queue, halted, cancelled } = setup(async () => {
      calls++
      throw failure(`http ${status}`, { status })
    })
    queue.enqueue(REQ, 10)
    await vi.runAllTimersAsync()

    expect(calls).toBe(1)
    expect(halted).toEqual([{ reason: `http ${status}`, stopped: 0, held: 10 }])
    expect(cancelled).toEqual([])
    expect(new Set(states(queue))).toEqual(new Set(['held']))
  })
})

describe('queue: NovelAI may have received the request', () => {
  it('does not resend it, gives the reservation back and goes on', async () => {
    let calls = 0
    const { queue, released, cancelled, halted } = setup(async () => {
      if (++calls === 1) throw cutOff()
      return '/img.png'
    })
    const [first] = queue.enqueue(REQ, 2)
    await vi.runAllTimersAsync()

    expect(calls).toBe(2)
    expect(states(queue)).toEqual(['failed', 'done'])
    expect(released).toEqual([first])
    expect(cancelled).toEqual([])
    expect(halted).toEqual([])
  })

  it('stops after three failures in a row', async () => {
    let calls = 0
    const { queue, halted, released, cancelled } = setup(async () => {
      calls++
      throw cutOff()
    })
    const ids = queue.enqueue(REQ, 10)
    await vi.runAllTimersAsync()

    expect(calls).toBe(3)
    expect(halted).toEqual([{ reason: 'cut off', stopped: 0, held: 7, repeated: 3 }])
    expect(released).toEqual(ids.slice(0, 3))
    expect(cancelled).toEqual([])
    expect(states(queue)).toEqual([...Array(3).fill('failed'), ...Array(7).fill('held')])
  })

  it('starts counting again after a success or a refused request', async () => {
    const outcomes = [cutOff(), cutOff(), null, cutOff(), cutOff(), failure('400', { status: 400 })]
    let calls = 0
    const { queue, halted } = setup(async () => {
      const error = outcomes[calls++ % outcomes.length]
      if (error) throw error
      return '/img.png'
    })
    queue.enqueue(REQ, 12)
    await vi.runAllTimersAsync()

    expect(calls).toBe(12)
    expect(halted).toEqual([])
  })

  it('says nothing about stopping when nothing was waiting', async () => {
    const { queue, halted } = setup(async () => {
      throw cutOff()
    })
    for (let i = 0; i < 4; i++) {
      queue.enqueue(REQ, 1)
      await vi.runAllTimersAsync()
    }
    expect(halted).toEqual([])
    expect(states(queue)).toEqual(['failed', 'failed', 'failed', 'failed'])
  })
})

describe('queue: request problems', () => {
  it('a 400 fails that image only and keeps the reservation used, however many in a row', async () => {
    let calls = 0
    const { queue, halted, released, cancelled } = setup(async () => {
      calls++
      throw failure('http 400', { status: 400 })
    })
    queue.enqueue(REQ, 6)
    await vi.runAllTimersAsync()

    expect(calls).toBe(6)
    expect(halted).toEqual([])
    expect([...released, ...cancelled]).toEqual([])
  })

  it('a network error that mentions "abort" is a failure, not a cancel', async () => {
    const { queue, cancelled } = setup(async () => {
      throw new Error('write ECONNABORTED: Software caused connection abort')
    })
    queue.enqueue(REQ, 1)
    await vi.runAllTimersAsync()

    expect(states(queue)).toEqual(['failed'])
    expect(cancelled).toEqual([])
  })
})

describe('queue: context', () => {
  it('is kept across the retries of one item and new for the next item', async () => {
    const seen: GenerationContext[] = []
    const { queue } = setup(async (_request, _id, _signal, context) => {
      seen.push(context)
      if (seen.length === 1) throw failure('503', { status: 503 })
      return '/img.png'
    })
    queue.enqueue(REQ, 2)
    await vi.runAllTimersAsync()

    expect(seen).toHaveLength(3)
    expect(seen[1]).toBe(seen[0])
    expect(seen[2]).not.toBe(seen[0])
  })

  it('haltAfter keeps the finished image and stops the rest', async () => {
    let calls = 0
    const { queue, halted, cancelled } = setup(async (_request, _id, _signal, context) => {
      calls++
      context.haltAfter = 'folder is gone'
      return '/rescued.png'
    })
    queue.enqueue(REQ, 3)
    await vi.runAllTimersAsync()

    expect(calls).toBe(1)
    expect(states(queue)).toEqual(['done', 'held', 'held'])
    expect(queue.status().items[0].filePath).toBe('/rescued.png')
    expect(cancelled).toEqual([])
    expect(halted).toEqual([{ reason: 'folder is gone', stopped: 0, held: 2 }])
  })
})
