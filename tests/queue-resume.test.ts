import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GenerationQueue, type GenerationContext } from '../src/main/queue/generation-queue'
import type { QueueStore } from '../src/main/queue/queue-store'
import type {
  GenerationRequest,
  QueueHalt,
  QueueItem,
  QueueItemState,
  SceneReservation
} from '../src/shared/types'

const REQ = { seed: 1, prompt: 'p' } as GenerationRequest
const RESERVATION: SceneReservation = { sceneId: 7, castId: '' }

const failure = (message: string, shape: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(message), shape)

/** Keeps what a real store would have on disk: copies, in save order */
class MemoryStore implements QueueStore {
  rows = new Map<string, QueueItem>()
  save(items: readonly QueueItem[]): void {
    for (const item of items) this.rows.set(item.id, structuredClone(item))
  }
  setState(ids: readonly string[], state: QueueItemState): void {
    for (const id of ids) {
      const row = this.rows.get(id)
      if (row) row.state = state
    }
  }
  remove(ids: readonly string[]): void {
    for (const id of ids) this.rows.delete(id)
  }
  load(): QueueItem[] {
    return [...this.rows.values()].map((row) => structuredClone(row))
  }
  states(): string[] {
    return [...this.rows.values()].map((row) => row.state)
  }
}

type Generate = ConstructorParameters<typeof GenerationQueue>[0]

function setup(
  generate: Generate,
  store = new MemoryStore()
): {
  queue: GenerationQueue
  store: MemoryStore
  halted: QueueHalt[]
  returned: string[]
} {
  const queue = new GenerationQueue(generate)
  queue.setDelayMs(0)
  const halted: QueueHalt[] = []
  const returned: string[] = []
  const giveBack = (items: QueueItem[]): void => {
    returned.push(...items.filter((item) => item.reservation).map((item) => item.id))
  }
  queue.on('halted', (halt: QueueHalt) => halted.push(halt))
  queue.on('cancelled', giveBack)
  queue.on('released', giveBack)
  queue.restore(store, store.load(), 'interrupted')
  return { queue, store, halted, returned }
}

const states = (queue: GenerationQueue): string[] => queue.summary().items.map((i) => i.state)
/** Generates nothing until the test lets go of it */
const never: Generate = () => new Promise(() => {})
const reserve = (queue: GenerationQueue, count: number): string[] =>
  queue.enqueueRequests(
    Array.from({ length: count }, (_, i) => ({ ...REQ, seed: 100 + i, sceneId: 7 })),
    () => {},
    Array.from({ length: count }, () => RESERVATION)
  )

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('queue: held after a stop', () => {
  it('holds plain images and sends exactly the unsent ones, in order, on resume', async () => {
    let broke = true
    const seeds: number[] = []
    const { queue, store, halted } = setup(async (request) => {
      if (broke && request.seed === 3) throw failure('no Anlas', { status: 402 })
      seeds.push(request.seed)
      return `/${request.seed}.png`
    })
    queue.enqueue(REQ, 5)
    await vi.runAllTimersAsync()

    expect(states(queue)).toEqual(['done', 'done', 'held', 'held', 'held'])
    expect(queue.summary()).toMatchObject({
      running: false,
      hold: { cause: 'halt', reason: 'no Anlas' }
    })
    expect(halted).toEqual([{ reason: 'no Anlas', stopped: 0, held: 3 }])
    expect(store.states()).toEqual(['held', 'held', 'held'])

    broke = false
    queue.resume()
    await vi.runAllTimersAsync()
    expect(seeds).toEqual([1, 2, 3, 4, 5])
    expect(states(queue)).toEqual(Array(5).fill('done'))
    expect(queue.summary().hold).toBeUndefined()
    expect(store.rows.size).toBe(0)
  })

  it('gives scene reservations back and holds only what has no scene to return to', async () => {
    const { queue, halted, returned, store } = setup(async () => {
      throw failure('no Anlas', { status: 402 })
    })
    const scene = reserve(queue, 2)
    const plain = queue.enqueue(REQ, 2)
    await vi.runAllTimersAsync()

    expect(states(queue)).toEqual(['cancelled', 'cancelled', 'held', 'held'])
    expect([...returned].sort()).toEqual([...scene].sort())
    expect(halted).toEqual([{ reason: 'no Anlas', stopped: 1, held: 2 }])
    expect([...store.rows.keys()]).toEqual(plain)
  })

  it('does not hold what the user’s own Anlas guard refused', async () => {
    const { queue, halted, store } = setup(async () => {
      throw failure('guard', { haltQueue: true })
    })
    queue.enqueue(REQ, 3)
    await vi.runAllTimersAsync()
    expect(states(queue)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    expect(halted).toEqual([{ reason: 'guard', stopped: 2 }])
    expect(store.rows.size).toBe(0)
  })

  it('holds the rest when an image could not be stored', async () => {
    const { queue } = setup(async () => {
      throw failure('disk full', { haltQueue: true, keepQueue: true })
    })
    queue.enqueue(REQ, 2)
    await vi.runAllTimersAsync()
    expect(states(queue)).toEqual(['held', 'held'])
  })

  it('sends new images while others are held, and keeps those held', async () => {
    let broke = true
    const { queue } = setup(async () => {
      if (broke) throw failure('401', { status: 401 })
      return '/img.png'
    })
    queue.enqueue(REQ, 2)
    await vi.runAllTimersAsync()
    broke = false
    queue.enqueue(REQ, 1)
    await vi.runAllTimersAsync()
    expect(states(queue)).toEqual(['held', 'held', 'done'])
  })

  it('cancels held images like waiting ones', async () => {
    const { queue, store } = setup(async () => {
      throw failure('401', { status: 401 })
    })
    const ids = queue.enqueue(REQ, 3)
    await vi.runAllTimersAsync()
    queue.cancel(ids.slice(0, 1))
    expect(states(queue)).toEqual(['cancelled', 'held', 'held'])
    expect([...store.rows.keys()]).toEqual(ids.slice(1))
    queue.cancel(ids)
    expect(queue.summary().hold).toBeUndefined()
    expect(store.rows.size).toBe(0)
  })

  it('draws no new wildcard line for the image that ran into the stop', async () => {
    const seen: GenerationContext[] = []
    const { queue } = setup(async (_request, _id, _signal, context) => {
      seen.push(context)
      if (seen.length === 1) throw failure('402', { status: 402 })
      return '/img.png'
    })
    queue.enqueue(REQ, 1)
    await vi.runAllTimersAsync()
    queue.resume()
    await vi.runAllTimersAsync()
    expect(seen[1]).toBe(seen[0])
  })
})

describe('queue: after a restart', () => {
  it('holds what was waiting, fails what was being generated, and sends nothing by itself', async () => {
    const before = setup(never)
    const plain = before.queue.enqueue(REQ, 3)
    const scene = reserve(before.queue, 2)
    expect(before.store.states()).toEqual(['generating', ...Array(4).fill('pending')])

    const generate = vi.fn(async (request: GenerationRequest) => `/${request.seed}.png`)
    const { queue, store, returned } = setup(generate, before.store)
    await vi.runAllTimersAsync()
    expect(generate).not.toHaveBeenCalled()
    expect(states(queue)).toEqual(['failed', 'held', 'held', 'held', 'held'])
    expect(queue.summary()).toMatchObject({ running: false, hold: { cause: 'restart' } })
    expect(queue.summary().items[0]).toMatchObject({ error: 'interrupted', retryable: true })
    expect(returned).toEqual([])

    // A held scene image still gives its reservation back
    queue.cancel([scene[1]])
    expect(returned).toEqual([scene[1]])

    queue.resume()
    await vi.runAllTimersAsync()
    expect(generate.mock.calls.map(([request]) => request.seed)).toEqual([2, 3, 100])
    // The interrupted one is still remembered
    expect([...store.rows.keys()]).toEqual([plain[0]])
  })

  it('gives an interrupted scene image back to its scene, once, however often it restarts', () => {
    const before = setup(never)
    const [first] = reserve(before.queue, 2)
    const second = setup(never, before.store)
    expect(second.returned).toEqual([first])
    expect(second.queue.summary().items[0]).toMatchObject({ state: 'failed' })
    expect(second.queue.summary().items[0].retryable).toBeUndefined()

    const third = setup(never, before.store)
    expect(third.returned).toEqual([])
    expect(states(third.queue)).toEqual(['held'])
  })

  it('keeps an interrupted plain image until it is dismissed', () => {
    const { store, queue } = setup(never)
    const [id] = queue.enqueue(REQ, 1)
    expect(states(setup(never, store).queue)).toEqual(['failed'])
    const again = setup(never, store)
    expect(states(again.queue)).toEqual(['failed'])
    again.queue.dismiss([id])
    expect(again.queue.summary().items).toEqual([])
    expect(states(setup(never, store).queue)).toEqual([])
  })

  it('counts an image that was waiting for a retry as unsent', async () => {
    const { queue, store } = setup(async () => {
      throw failure('busy', { status: 503 })
    })
    queue.enqueue(REQ, 1)
    await vi.advanceTimersByTimeAsync(100)
    expect(queue.summary().items[0].retrying).toBe(true)
    expect(states(setup(never, store).queue)).toEqual(['held'])
  })

  it('saves nothing about finished images', async () => {
    const { queue, store } = setup(async () => '/img.png')
    queue.enqueue(REQ, 3)
    await vi.runAllTimersAsync()
    expect(store.rows.size).toBe(0)
  })

  it('forget() drops everything without giving reservations back', () => {
    const before = setup(never)
    reserve(before.queue, 3)
    const { queue, store, returned } = setup(never, before.store)
    returned.length = 0
    queue.forget()
    expect(queue.summary().items).toEqual([])
    expect(returned).toEqual([])
    expect(store.rows.size).toBe(0)
  })
})

describe('queue: retrying failed images', () => {
  it('queues them again at the end with the same request', async () => {
    let refuse = true
    const seeds: number[] = []
    const { queue, store } = setup(async (request) => {
      seeds.push(request.seed)
      if (refuse && request.seed === 1) throw failure('bad request', { status: 400 })
      return '/img.png'
    })
    const ids = queue.enqueue(REQ, 3)
    await vi.runAllTimersAsync()
    expect(queue.summary().items[0]).toMatchObject({ state: 'failed', retryable: true })

    refuse = false
    queue.retry(ids)
    expect(store.rows.size).toBe(1)
    await vi.runAllTimersAsync()
    expect(seeds).toEqual([1, 2, 3, 1])
    expect(queue.summary().items.map((i) => [i.id, i.state])).toEqual([
      [ids[1], 'done'],
      [ids[2], 'done'],
      [ids[0], 'done']
    ])
    expect(queue.summary().items[2]).not.toHaveProperty('error')
    expect(store.rows.size).toBe(0)
  })

  it('refuses an image whose reservation already went back to its scene', async () => {
    const generate = vi.fn(async (): Promise<string> => {
      throw failure('cut off', { delivery: 'unknown' })
    })
    const { queue, returned } = setup(generate)
    const ids = reserve(queue, 1)
    await vi.runAllTimersAsync()
    expect(returned).toEqual(ids)
    expect(queue.summary().items[0].retryable).toBeUndefined()
    queue.retry(ids)
    await vi.runAllTimersAsync()
    expect(generate).toHaveBeenCalledTimes(1)
    expect(states(queue)).toEqual(['failed'])
  })

  it('refuses an image whose scene was deleted, since its number may belong to a new scene', async () => {
    const { queue } = setup(async () => {
      throw failure('bad request', { status: 400 })
    })
    const ids = reserve(queue, 1)
    await vi.runAllTimersAsync()
    expect(queue.summary().items[0].retryable).toBe(true)
    queue.detachDeletedScenes([7])
    expect(queue.summary().items[0].retryable).toBeUndefined()
    queue.retry(ids)
    expect(states(queue)).toEqual(['failed'])
  })

  it('leaves everything that did not fail alone', async () => {
    const { queue } = setup(async () => '/img.png')
    const ids = queue.enqueue(REQ, 2)
    await vi.runAllTimersAsync()
    queue.retry(ids)
    queue.dismiss(ids)
    expect(states(queue)).toEqual(['done', 'done'])
  })
})

describe('queue: before the process ends', () => {
  it('waits for the image being generated, starts no other, and keeps the rest saved', async () => {
    const started: number[] = []
    const { queue, store } = setup(async (request) => {
      started.push(request.seed)
      await new Promise((resolve) => setTimeout(resolve, 5000))
      return '/img.png'
    })
    queue.enqueue(REQ, 3)
    await vi.advanceTimersByTimeAsync(1000)
    let drained = false
    void queue.drain(45_000).then(() => (drained = true))
    await vi.advanceTimersByTimeAsync(3000)
    expect(drained).toBe(false)
    await vi.advanceTimersByTimeAsync(1100)
    expect(drained).toBe(true)
    await vi.runAllTimersAsync()
    expect(started).toEqual([1])
    expect(states(queue)).toEqual(['done', 'pending', 'pending'])
    expect(store.states()).toEqual(['pending', 'pending'])
  })

  it('gives up on an image that takes too long and leaves it marked as sent', async () => {
    const { queue, store } = setup(never)
    queue.enqueue(REQ, 2)
    let drained = false
    void queue.drain(45_000).then(() => (drained = true))
    await vi.advanceTimersByTimeAsync(44_000)
    expect(drained).toBe(false)
    await vi.advanceTimersByTimeAsync(1100)
    expect(drained).toBe(true)
    expect(store.states()).toEqual(['generating', 'pending'])
  })

  it('does not wait when nothing is being generated, or only for a retry', async () => {
    const idle = setup(never)
    await idle.queue.drain(45_000)

    const { queue } = setup(async () => {
      throw failure('busy', { status: 503 })
    })
    queue.enqueue(REQ, 1)
    await vi.advanceTimersByTimeAsync(100)
    await queue.drain(45_000)
  })
})

describe('queue: paused with a saved queue', () => {
  const slow: Generate = async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return `/${request.seed}.png`
  }

  it('keeps the paused images saved, and holds them for the user after a restart', async () => {
    const { queue, store } = setup(slow)
    queue.enqueue(REQ, 3)
    await vi.advanceTimersByTimeAsync(500)
    queue.setPaused(true)
    await vi.runAllTimersAsync()
    expect(states(queue)).toEqual(['done', 'pending', 'pending'])
    expect(queue.summary()).toMatchObject({ running: false, paused: true })
    expect(store.states()).toEqual(['pending', 'pending'])

    const next = setup(slow, store)
    expect(states(next.queue)).toEqual(['held', 'held'])
    expect(next.queue.summary()).toMatchObject({ paused: false, hold: { cause: 'restart' } })
    next.queue.resume()
    await vi.runAllTimersAsync()
    expect(states(next.queue)).toEqual(['done', 'done'])
    expect(store.rows.size).toBe(0)
  })

  it('sends held images when they are resumed during a pause', async () => {
    const store = new MemoryStore()
    setup(never, store).queue.enqueue(REQ, 3)
    const { queue } = setup(slow, store)
    expect(states(queue)).toEqual(['failed', 'held', 'held'])
    queue.enqueue({ ...REQ, seed: 50 }, 2)
    await vi.advanceTimersByTimeAsync(500)
    queue.setPaused(true)
    await vi.runAllTimersAsync()
    expect(states(queue).sort()).toEqual(['done', 'failed', 'held', 'held', 'pending'])

    queue.resume()
    await vi.runAllTimersAsync()
    expect(queue.summary().paused).toBe(false)
    expect(states(queue).sort()).toEqual(['done', 'done', 'done', 'done', 'failed'])
  })

  it('stops for the end of the process while paused without losing what waits', async () => {
    const { queue, store, returned } = setup(slow)
    reserve(queue, 2)
    await vi.advanceTimersByTimeAsync(500)
    queue.setPaused(true)
    await vi.runAllTimersAsync()
    await queue.drain(45_000)
    queue.shutdown()
    expect(store.states()).toEqual(['pending'])
    expect(returned).toEqual([])
  })
})
