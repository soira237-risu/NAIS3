import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServerApi } from '../src/renderer/src/server-client/server-api'
import {
  createServerLifecycle,
  HELLO_EVENT,
  RESTARTING_EVENT,
  type ServerLifecycleState
} from '../src/renderer/src/server-client/server-lifecycle'

// The web client noticing a restarted server: boot ids from the event stream's hello and
// /healthz, the restarting announcement, and the reload once a new process answers.

class FakeSource {
  static instances: FakeSource[] = []
  readyState = 0
  private readonly listeners = new Map<string, ((event: MessageEvent) => void)[]>()

  constructor() {
    FakeSource.instances.push(this)
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    this.readyState = 2
  }

  fire(type: string, payload?: unknown): void {
    const data = payload === undefined ? '' : JSON.stringify(payload)
    for (const listener of this.listeners.get(type) ?? []) listener({ data } as MessageEvent)
  }
}

function setup(health: () => Response | Promise<Response>): {
  states: ServerLifecycleState[]
  reload: ReturnType<typeof vi.fn>
  polls: () => number
  source: FakeSource
  lifecycle: ReturnType<typeof createServerLifecycle>
} {
  const states: ServerLifecycleState[] = []
  const reload = vi.fn()
  let polls = 0
  const lifecycle = createServerLifecycle({
    fetch: (async (url: string) => {
      expect(url).toBe('/healthz')
      polls++
      return health()
    }) as unknown as typeof fetch,
    reload,
    onStateChange: (state) => states.push(state),
    pollDelayMs: () => 100
  })
  const source = new FakeSource()
  lifecycle.attach(source)
  return { states, reload, polls: () => polls, source, lifecycle }
}

const healthy = (bootId: string) => () =>
  new Response(JSON.stringify({ ok: true, dbVersion: 40, bootId }), { status: 200 })

beforeEach(() => {
  vi.useFakeTimers()
  FakeSource.instances = []
})

afterEach(() => {
  vi.useRealTimers()
})

describe('server lifecycle: boot ids', () => {
  it('takes the first hello as this page’s server and ignores repeats of it', () => {
    const t = setup(healthy('a'))
    t.source.fire(HELLO_EVENT, { bootId: 'a' })
    t.source.fire(HELLO_EVENT, { bootId: 'a' })
    expect(t.reload).not.toHaveBeenCalled()
    expect(t.states).toEqual([])
    // 'a' is now this page's server, so another id is a restart
    t.source.fire(HELLO_EVENT, { bootId: 'b' })
    expect(t.reload).toHaveBeenCalledTimes(1)
  })

  it('reloads when a reconnected stream greets with a different boot id (restart it missed)', () => {
    const t = setup(healthy('b'))
    t.source.fire(HELLO_EVENT, { bootId: 'a' })
    const reconnected = new FakeSource()
    t.lifecycle.attach(reconnected)
    reconnected.fire(HELLO_EVENT, { bootId: 'b' })
    expect(t.reload).toHaveBeenCalledTimes(1)
    expect(t.states).toEqual(['reloading'])
    // Only once, however many ways the new server is seen
    reconnected.fire(HELLO_EVENT, { bootId: 'c' })
    expect(t.reload).toHaveBeenCalledTimes(1)
  })

  it('ignores malformed greetings', () => {
    const t = setup(healthy('a'))
    t.source.fire(HELLO_EVENT)
    t.source.fire(HELLO_EVENT, { bootId: 7 })
    for (const listener of [() => t.source.fire(HELLO_EVENT, 'not json')]) listener()
    expect(t.reload).not.toHaveBeenCalled()
    // None of them was taken as this page's server: the first real hello is
    t.source.fire(HELLO_EVENT, { bootId: 'a' })
    t.source.fire(HELLO_EVENT, { bootId: 'a' })
    expect(t.reload).not.toHaveBeenCalled()
  })
})

describe('server lifecycle: announced restart', () => {
  it('shows the restarting state and polls /healthz until a new process answers', async () => {
    let answer: () => Response | Promise<Response> = healthy('a')
    const t = setup(() => answer())
    t.source.fire(HELLO_EVENT, { bootId: 'a' })
    t.source.fire(RESTARTING_EVENT, { bootId: 'a' })
    expect(t.states).toEqual(['restarting'])

    // The old process still answers for a moment, then nothing listens
    await vi.advanceTimersByTimeAsync(100)
    expect(t.polls()).toBe(1)
    answer = () => Promise.reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(200)
    answer = () => new Response(JSON.stringify({ ok: false, bootId: 'b' }), { status: 503 })
    await vi.advanceTimersByTimeAsync(100)
    expect(t.reload).not.toHaveBeenCalled()

    answer = healthy('b')
    await vi.advanceTimersByTimeAsync(100)
    expect(t.reload).toHaveBeenCalledTimes(1)
    expect(t.states).toEqual(['restarting', 'reloading'])
    const polled = t.polls()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.polls()).toBe(polled)
  })

  it('reloads from the reconnected stream if that comes before the poll', async () => {
    const t = setup(() => Promise.reject(new TypeError('Failed to fetch')))
    t.source.fire(HELLO_EVENT, { bootId: 'a' })
    t.source.fire(RESTARTING_EVENT, { bootId: 'a' })
    const reconnected = new FakeSource()
    t.lifecycle.attach(reconnected)
    reconnected.fire(HELLO_EVENT, { bootId: 'b' })
    expect(t.reload).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(500)
    expect(t.reload).toHaveBeenCalledTimes(1)
  })
})

describe('server lifecycle: wiring in window.nais', () => {
  it('hands every new event stream to onEventSource', async () => {
    const seen: unknown[] = []
    createServerApi({
      fetch: (async () => new Response('{}')) as unknown as typeof fetch,
      createEventSource: () => {
        const source = new FakeSource()
        return source
      },
      clientId: 'c1',
      reconnectDelayMs: () => 10,
      onEventSource: (source) => seen.push(source)
    })
    expect(seen).toEqual([FakeSource.instances[0]])
    // The browser gave up (server down): window.nais opens a new stream, which is handed over too
    FakeSource.instances[0].readyState = 2
    FakeSource.instances[0].fire('error')
    await vi.advanceTimersByTimeAsync(10)
    expect(FakeSource.instances).toHaveLength(2)
    expect(seen).toEqual([FakeSource.instances[0], FakeSource.instances[1]])
  })
})
