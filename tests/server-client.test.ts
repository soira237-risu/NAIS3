import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createServerApi,
  isLocalChannel,
  parseServerJson,
  randomClientId,
  toMediaUrl,
  ServerUnreachableError,
  type ServerApiOptions
} from '../src/renderer/src/server-client/server-api'
import { QueuePatches } from '../src/server/http/queue-stream'
import type { QueueItemSummary, QueueStatus } from '../src/shared/types'

// window.nais for the server's web client, with fetch and EventSource replaced by fakes.

class FakeEventSource {
  static instances: FakeEventSource[] = []
  readyState = 0
  closed = false
  private readonly listeners = new Map<string, ((event: MessageEvent) => void)[]>()

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0
  }

  fire(type: string, data?: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent)
    }
  }

  open(): void {
    this.readyState = 1
    this.fire('open')
  }
}

type Call = { url: string; init: RequestInit }

function fakeServer(answers: Record<string, () => Response>): {
  fetch: typeof fetch
  calls: Call[]
} {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const channel = decodeURIComponent(url.replace('/api/invoke/', ''))
    const answer = answers[channel]
    if (!answer)
      return new Response(JSON.stringify({ error: `No handler for ${channel}` }), { status: 404 })
    return answer()
  }) as unknown as typeof fetch
  return { fetch: fetchImpl, calls }
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

type TestApi = {
  api: ReturnType<typeof createServerApi>
  calls: Call[]
  source: () => FakeEventSource
  visibility: EventTarget & { visibilityState: DocumentVisibilityState }
}

function makeApi(
  answers: Record<string, () => Response>,
  extra: Partial<ServerApiOptions> = {}
): TestApi {
  FakeEventSource.instances = []
  const server = fakeServer(answers)
  const visibility = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState }
  visibility.visibilityState = 'visible'
  const api = createServerApi({
    fetch: server.fetch,
    createEventSource: (url) => new FakeEventSource(url),
    document: visibility as unknown as ServerApiOptions['document'],
    clientId: 'client-1',
    reconnectDelayMs: () => 5,
    ...extra
  })
  return { api, calls: server.calls, source: () => FakeEventSource.instances.at(-1)!, visibility }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('server client: image URLs', () => {
  it('rewrites nais-image URLs that start a string, at any depth', () => {
    expect(toMediaUrl('nais-image://local/?path=C%3A%5Ca.png')).toBe('/media?path=C%3A%5Ca.png')
    expect(toMediaUrl('nais-image://local/?thumb=image&id=3&v=x')).toBe(
      '/media?thumb=image&id=3&v=x'
    )
    expect(toMediaUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA')

    const parsed = parseServerJson(
      JSON.stringify({
        items: [
          {
            thumbnailUrl: 'nais-image://local/?thumb=image&id=1&v=a',
            filePath: 'C:\\images\\a.png',
            prompt: 'see nais-image://local/?path=x for details',
            nested: { list: ['nais-image://local/?path=y', 3, null, true] }
          }
        ],
        nais: 'nais-image://local/'
      })
    )
    expect(parsed).toEqual({
      items: [
        {
          thumbnailUrl: '/media?thumb=image&id=1&v=a',
          // file paths go back to the server unchanged
          filePath: 'C:\\images\\a.png',
          // user text that only contains the prefix is untouched
          prompt: 'see nais-image://local/?path=x for details',
          nested: { list: ['/media?path=y', 3, null, true] }
        }
      ],
      nais: '/media'
    })
  })

  it('builds /media URLs in imageUrl() only in the server build', async () => {
    const { imageUrl } = await import('../src/renderer/src/lib/constants')
    expect(imageUrl('C:\\x\\a b.png')).toBe('nais-image://local/?path=C%3A%5Cx%5Ca%20b.png')
    vi.stubEnv('VITE_NAIS_RUNTIME', 'server')
    expect(imageUrl('C:\\x\\a b.png')).toBe('/media?path=C%3A%5Cx%5Ca%20b.png')
    expect(imageUrl('data:image/png;base64,AA')).toBe('data:image/png;base64,AA')
    expect(imageUrl('blob:http://x/1')).toBe('blob:http://x/1')
  })

  it('makes 32-character hex client ids', () => {
    const id = randomClientId()
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(randomClientId()).not.toBe(id)
  })
})

describe('server client: invoke', () => {
  it('posts the request as JSON with the client id and returns the result', async () => {
    const { api, calls } = makeApi({
      'settings:get': json({ result: { value: 'nais-image://local/?path=p' } }),
      'queue:cancel': json({}),
      'queue:status': json({ result: { items: [], running: false, delayMs: 0 } }),
      'test:null': json({ result: null })
    })
    expect(api.runtime).toBe('server')
    await expect(api.invoke('settings:get', { key: 'k' })).resolves.toEqual({
      value: '/media?path=p'
    })
    expect(calls[0].url).toBe('/api/invoke/settings%3Aget')
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.headers).toEqual({
      'content-type': 'application/json',
      'x-nais-client': 'client-1'
    })
    expect(calls[0].init.body).toBe('{"key":"k"}')

    // {} = the handler returned undefined; undefined requests send an empty body
    await expect(api.invoke('queue:cancel', { ids: [] })).resolves.toBeUndefined()
    await expect(api.invoke('queue:status', undefined)).resolves.toEqual({
      items: [],
      running: false,
      delayMs: 0
    })
    expect(calls[2].init.body).toBe('')
    await expect(
      (api.invoke as (channel: string, req: unknown) => Promise<unknown>)('test:null', undefined)
    ).resolves.toBeNull()
  })

  it('turns server errors into rejected promises with the server message', async () => {
    const { api } = makeApi({
      'settings:get': json({ error: 'database is locked' }, 500),
      'app:version': () => new Response('<html>bad gateway</html>', { status: 502 })
    })
    await expect(api.invoke('settings:get', { key: 'k' })).rejects.toThrow('database is locked')
    await expect(api.invoke('app:version', undefined)).rejects.toThrow('app:version: HTTP 502')
  })

  it('answers window channels in the browser without calling the server', async () => {
    const { api, calls } = makeApi({})
    expect(isLocalChannel('window:control')).toBe(true)
    expect(isLocalChannel('images:copy')).toBe(false)
    await expect(api.invoke('window:getZoom', undefined)).resolves.toEqual({ factor: 1 })
    await expect(api.invoke('window:zoom', { command: 'in' })).resolves.toEqual({ factor: 1 })
    await expect(api.invoke('window:control', { action: 'close' })).resolves.toBeUndefined()
    await expect(api.invoke('window:setBackground', { color: '#000' })).resolves.toBeUndefined()
    expect(calls).toHaveLength(0)
  })
})

describe('server client: events', () => {
  it('shares one EventSource for this client and parses payloads', async () => {
    const { api, source } = makeApi({})
    expect(FakeEventSource.instances).toHaveLength(1)
    expect(source().url).toBe('/api/events?client=client-1&queue=patch&previews=pull')

    const progress = vi.fn()
    const progressAgain = vi.fn()
    const off = api.on('generation:progress', progress)
    api.on('generation:progress', progressAgain)
    const scenes = vi.fn()
    api.on('scenes:reservationsChanged', scenes)
    expect(FakeEventSource.instances).toHaveLength(1)
    expect(source().listenerCount('generation:progress')).toBe(1)

    source().fire('generation:progress', '{"id":"a","stepIx":1,"totalSteps":2}')
    source().fire('scenes:changed', '{"sceneId":1,"filePath":"x"}')
    source().fire('scenes:reservationsChanged', '')
    expect(progress).toHaveBeenCalledWith({ id: 'a', stepIx: 1, totalSteps: 2 })
    expect(progressAgain).toHaveBeenCalledTimes(1)
    expect(scenes).toHaveBeenCalledWith(undefined)

    off()
    source().fire('generation:progress', '{"id":"b","stepIx":2,"totalSteps":2}')
    expect(progress).toHaveBeenCalledTimes(1)
    expect(progressAgain).toHaveBeenCalledTimes(2)
  })

  it('pulls the newest preview once at a time and drops one that arrives after the item ended', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3])
    let seq = 0
    let release: (() => void) | null = null
    const previewCalls: string[] = []
    const fetchImpl = (async (url: string) => {
      previewCalls.push(url)
      seq++
      if (seq === 1) await new Promise<void>((resolve) => (release = resolve))
      return new Response(png, {
        headers: {
          'x-nais-preview-seq': String(seq === 1 ? 1 : seq === 2 ? 3 : 6),
          'x-nais-preview-id': 'a'
        }
      })
    }) as unknown as typeof fetch
    const { api, source } = makeApi({}, { fetch: fetchImpl })
    const progress = vi.fn()
    api.on('generation:progress', progress)
    api.on('queue:changed', () => {})
    source().fire('queue:changed', '{"items":[{"id":"a","state":"generating"}]}')
    source().fire('generation:progress', '{"id":"a","stepIx":1,"totalSteps":3,"previewSeq":1}')
    source().fire('generation:progress', '{"id":"a","stepIx":2,"totalSteps":3,"previewSeq":2}')
    source().fire('generation:progress', '{"id":"a","stepIx":3,"totalSteps":3,"previewSeq":3}')
    // Step counters arrive at once; only one preview fetch runs at a time
    expect(progress.mock.calls.map((call) => call[0])).toEqual([
      { id: 'a', stepIx: 1, totalSteps: 3 },
      { id: 'a', stepIx: 2, totalSteps: 3 },
      { id: 'a', stepIx: 3, totalSteps: 3 }
    ])
    expect(previewCalls).toEqual(['/api/preview'])
    release!()
    await vi.waitFor(() => expect(previewCalls).toHaveLength(2))
    await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(5))
    // A fetched preview carries the newest step, never an older one
    expect(progress.mock.calls[3][0]).toEqual({
      id: 'a',
      stepIx: 3,
      totalSteps: 3,
      previewPng: btoa(String.fromCharCode(...png))
    })

    // The item is done: a preview fetched after that is not shown
    seq = 3
    source().fire('generation:progress', '{"id":"a","stepIx":3,"totalSteps":3,"previewSeq":5}')
    source().fire('queue:changed', '{"items":[{"id":"a","state":"done"}]}')
    await vi.waitFor(() => expect(previewCalls).toHaveLength(3))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(progress).toHaveBeenCalledTimes(6)
  })

  it('hands on a preview a server sends inline (one from before pulling) without fetching', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const { api, source } = makeApi({}, { fetch: fetchImpl })
    const progress = vi.fn()
    api.on('generation:progress', progress)
    source().fire('queue:changed', '{"items":[{"id":"a","state":"generating"}]}')
    source().fire('generation:progress', '{"id":"a","stepIx":1,"totalSteps":3,"previewPng":"iVBO"}')
    expect(progress).toHaveBeenCalledWith({ id: 'a', stepIx: 1, totalSteps: 3, previewPng: 'iVBO' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('re-reads queue and balance after a reconnect, not on the first connect', async () => {
    const { api, calls, source } = makeApi({
      'queue:status': json({ result: { items: [], running: true, delayMs: 600 } }),
      'nai:balance': json({ result: { anlas: 1234, tier: 3 } })
    })
    const queue = vi.fn()
    const balance = vi.fn()
    api.on('queue:changed', queue)
    api.on('anlas:balance', balance)

    source().open()
    await Promise.resolve()
    expect(calls).toHaveLength(0)

    // the browser reconnected by itself (stream dropped, then open again)
    source().readyState = 0
    source().fire('error')
    source().open()
    await vi.waitFor(() => expect(balance).toHaveBeenCalled())
    expect(queue).toHaveBeenCalledWith({ items: [], running: true, delayMs: 600 })
    expect(balance).toHaveBeenCalledWith({ anlas: 1234, tier: 3 })
    expect(calls.map((call) => call.url)).toEqual([
      '/api/invoke/queue%3Astatus',
      '/api/invoke/nai%3Abalance'
    ])
    // the browser kept retrying itself: no extra EventSource
    expect(FakeEventSource.instances).toHaveLength(1)
  })

  it('reconnects with a new EventSource when the browser gives up, keeping listeners', async () => {
    const { api, source } = makeApi({
      'queue:status': json({ result: { items: [], running: false, delayMs: 0 } }),
      'nai:balance': json({ result: { anlas: null, tier: null } })
    })
    const queue = vi.fn()
    const balance = vi.fn()
    api.on('queue:changed', queue)
    api.on('anlas:balance', balance)
    const first = source()
    first.open()
    first.readyState = 2
    first.fire('error')
    expect(first.closed).toBe(true)
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
    const second = source()
    expect(second.listenerCount('queue:changed')).toBe(1)

    second.open()
    await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(1))
    // no account: nothing to replay as anlas:balance
    expect(balance).not.toHaveBeenCalled()
    second.fire('queue:changed', '{"items":[],"running":true,"delayMs":0}')
    expect(queue).toHaveBeenLastCalledWith({ items: [], running: true, delayMs: 0 })
    // events on the old source are ignored
    first.fire('error')
    expect(FakeEventSource.instances).toHaveLength(2)
  })

  it('rebuilds the queue from a snapshot and patches and hands it on as queue:changed', async () => {
    const { api, source } = makeApi({})
    const queue = vi.fn()
    api.on('queue:changed', queue)
    const first = source()
    first.open()
    const a = { id: 'a', state: 'pending', request: {} }
    const b = { id: 'b', state: 'pending', request: { sceneId: 2 } }
    // The snapshot only gives the patches something to start from: the stores read the queue
    // themselves when the page starts or comes back
    first.fire(
      'queue:snapshot',
      JSON.stringify({ seq: 4, status: { items: [a, b], running: false, delayMs: 600 } })
    )
    expect(queue).not.toHaveBeenCalled()
    first.fire(
      'queue:patch',
      JSON.stringify({
        seq: 5,
        running: true,
        delayMs: 600,
        items: [{ ...a, state: 'generating' }]
      })
    )
    expect(queue).toHaveBeenLastCalledWith({
      items: [{ ...a, state: 'generating' }, b],
      running: true,
      delayMs: 600
    })
    first.fire(
      'queue:patch',
      JSON.stringify({
        seq: 6,
        running: true,
        delayMs: 600,
        removed: ['a'],
        items: [{ id: 'c', state: 'pending', request: {} }]
      })
    )
    expect(queue).toHaveBeenLastCalledWith({
      items: [b, { id: 'c', state: 'pending', request: {} }],
      running: true,
      delayMs: 600
    })
    expect(queue).toHaveBeenCalledTimes(2)

    // A patch that does not follow: nothing is handed on, a new stream starts from a snapshot
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    first.fire('queue:patch', JSON.stringify({ seq: 8, running: true, delayMs: 600 }))
    expect(queue).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    expect(first.closed).toBe(true)
    const second = source()
    expect(second).not.toBe(first)
    // The old stream is no longer listened to
    first.fire(
      'queue:patch',
      JSON.stringify({ seq: 7, running: false, delayMs: 0, items: [], replace: true })
    )
    expect(queue).toHaveBeenCalledTimes(2)
    // A patch that says it all needs nothing before it
    second.fire(
      'queue:patch',
      JSON.stringify({ seq: 1, running: false, delayMs: 0, items: [b], replace: true })
    )
    expect(queue).toHaveBeenLastCalledWith({ items: [b], running: false, delayMs: 0 })
  })

  it('starts the queue over when the browser reconnects the stream by itself', () => {
    const { api, source } = makeApi({})
    const queue = vi.fn()
    api.on('queue:changed', queue)
    const stream = source()
    stream.open()
    stream.fire(
      'queue:snapshot',
      JSON.stringify({ seq: 3, status: { items: [], running: false, delayMs: 0 } })
    )
    // The connection dropped; the browser retries on the same EventSource
    stream.readyState = 0
    stream.fire('error')
    stream.open()
    // The restarted server counts from 1 again: an old base must not take its patches
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    stream.fire('queue:patch', JSON.stringify({ seq: 4, running: true, delayMs: 0 }))
    warn.mockRestore()
    expect(queue).not.toHaveBeenCalledWith({ items: [], running: true, delayMs: 0 })
    expect(FakeEventSource.instances).toHaveLength(2)
  })

  it('does not put the re-read status over a patch that arrived meanwhile', async () => {
    let answer = (): void => {}
    const { api, source } = makeApi(
      {},
      {
        fetch: (() =>
          new Promise((resolve) => {
            answer = () => resolve(json({ result: { items: [], running: false, delayMs: 0 } })())
          })) as unknown as typeof fetch
      }
    )
    const missed = vi.fn()
    const queue = vi.fn()
    api.on('events:missed', missed)
    api.on('queue:changed', queue)
    source().open()
    source().fire('error')
    source().open()
    source().fire(
      'queue:snapshot',
      JSON.stringify({ seq: 1, status: { items: [], running: false, delayMs: 0 } })
    )
    source().fire('queue:patch', JSON.stringify({ seq: 2, running: true, delayMs: 1 }))
    answer()
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(1))
    expect(queue.mock.calls).toEqual([[{ items: [], running: true, delayMs: 1 }]])
  })

  describe('queue digest', () => {
    const item = (id: string, state: QueueItemSummary['state'] = 'pending'): QueueItemSummary => ({
      id,
      state,
      request: {}
    })
    const queueOf = (items: QueueItemSummary[]): QueueStatus => ({
      items,
      running: true,
      delayMs: 600
    })

    /** The server's encoder (server/http/queue-stream.ts) feeding the page's current stream */
    function serverFeed(source: () => FakeEventSource): {
      snapshot(status: QueueStatus): void
      change(status: QueueStatus): void
    } {
      const patches = new QueuePatches()
      return {
        snapshot(status: QueueStatus): void {
          const { snapshot } = patches.snapshot(status, true)
          source().fire('queue:snapshot', JSON.stringify(snapshot))
        },
        change(status: QueueStatus): void {
          source().fire('queue:patch', JSON.stringify(patches.change(status, true)))
        }
      }
    }

    it('heals a status that went wrong in the page within one patch', async () => {
      let truth = queueOf([item('a'), item('b'), item('c')])
      const { api, source, calls } = makeApi({ 'queue:status': () => json({ result: truth })() })
      const queue = vi.fn()
      const missed = vi.fn()
      api.on('queue:changed', queue)
      api.on('events:missed', missed)
      const server = serverFeed(source)
      source().open()
      server.snapshot(truth)
      truth = queueOf([item('a', 'generating'), item('b'), item('c')])
      server.change(truth)
      expect(queue).toHaveBeenCalledTimes(1)
      expect(queue).toHaveBeenLastCalledWith(truth)

      // Tamper with the page's copy: the handed-on status is the base the next patch applies to
      const handed = queue.mock.calls[0][0] as QueueStatus
      handed.items[1] = item('b', 'cancelled')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      truth = queueOf([item('a', 'done'), item('b'), item('c')])
      server.change(truth)
      // The wrong status is not handed on; a new stream (still with patches) starts over
      expect(queue).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('does not match'))
      warn.mockRestore()
      expect(FakeEventSource.instances).toHaveLength(2)
      expect(source().url).toContain('queue=patch')
      // It opens, re-reads the queue as after any gap, and takes patches from its snapshot
      source().open()
      server.snapshot(truth)
      await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(2))
      expect(missed).toHaveBeenCalledTimes(1)
      expect(queue).toHaveBeenLastCalledWith(truth)
      expect(calls.filter((call) => call.url.endsWith('queue%3Astatus'))).toHaveLength(1)
      truth = queueOf([item('a', 'done'), item('b', 'generating'), item('c')])
      server.change(truth)
      expect(queue).toHaveBeenCalledTimes(3)
      expect(queue).toHaveBeenLastCalledWith(truth)
    })

    it('takes the whole status again when mismatches come back', () => {
      let time = 0
      const { api, source } = makeApi(
        { 'queue:status': json({ result: queueOf([]) }) },
        { now: () => time }
      )
      const queue = vi.fn()
      api.on('queue:changed', queue)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const broken = (seq: number): void => {
        // A patch whose digest the page cannot reach (an encoder that left something out)
        source().fire(
          'queue:patch',
          JSON.stringify({
            seq,
            running: true,
            delayMs: 0,
            items: [],
            replace: true,
            digest: '1.x'
          })
        )
      }
      source().open()
      broken(1)
      expect(FakeEventSource.instances).toHaveLength(2)
      expect(source().url).toContain('queue=patch')
      // Long after the first one: a rare fault, healed again with patches
      time = 10 * 60_000
      source().open()
      broken(2)
      expect(FakeEventSource.instances).toHaveLength(3)
      expect(source().url).toContain('queue=patch')
      // Soon after: patches are not trusted any more in this page
      time += 1000
      source().open()
      broken(3)
      expect(FakeEventSource.instances).toHaveLength(4)
      expect(source().url).not.toContain('queue=patch')
      expect(queue).not.toHaveBeenCalled()
      // Such a stream carries 'queue:changed' as before patches
      source().open()
      source().fire('queue:changed', JSON.stringify(queueOf([item('z')])))
      expect(queue).toHaveBeenLastCalledWith(queueOf([item('z')]))
      warn.mockRestore()
    })

    it('takes the whole status when it cannot agree with the server on a snapshot', () => {
      const { api, source } = makeApi({ 'queue:status': json({ result: queueOf([]) }) })
      api.on('queue:changed', vi.fn())
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      source().open()
      source().fire(
        'queue:snapshot',
        JSON.stringify({ seq: 1, status: queueOf([item('a')]), digest: '1.0' })
      )
      warn.mockRestore()
      expect(FakeEventSource.instances).toHaveLength(2)
      expect(source().url).not.toContain('queue=patch')
    })
  })

  it('re-reads state when the tab becomes visible, asking for the balance at most once a minute', async () => {
    let time = 0
    const { api, calls, visibility, source } = makeApi(
      {
        'queue:status': json({ result: { items: [], running: false, delayMs: 0 } }),
        'nai:balance': json({ result: { anlas: 5, tier: 1 } })
      },
      { now: () => time }
    )
    const queue = vi.fn()
    api.on('queue:changed', queue)
    source().open()

    visibility.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    time = 30_000
    visibility.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(2))
    expect(calls.map((call) => call.url).filter((url) => url.includes('balance'))).toHaveLength(1)
    time = 61_000
    visibility.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(calls).toHaveLength(5))

    // hidden → nothing; visible with a closed stream → a new connection
    visibility.visibilityState = 'hidden'
    visibility.dispatchEvent(new Event('visibilitychange'))
    expect(calls).toHaveLength(5)
    source().close()
    visibility.visibilityState = 'visible'
    visibility.dispatchEvent(new Event('visibilitychange'))
    expect(FakeEventSource.instances).toHaveLength(2)
  })
})

describe('server client: back from the background', () => {
  const idle = { items: [], running: false, delayMs: 0 }
  const answers = {
    'queue:status': json({ result: idle }),
    'nai:balance': json({ result: { anlas: null, tier: null } })
  }

  function setVisible(visibility: TestApi['visibility'], state: DocumentVisibilityState): void {
    visibility.visibilityState = state
    visibility.dispatchEvent(new Event('visibilitychange'))
  }

  it('tells the stores that events were missed, then replays the queue status', async () => {
    const { api, source } = makeApi(answers)
    const log: string[] = []
    api.on('events:missed', () => log.push('missed'))
    api.on('queue:changed', () => log.push('queue'))
    source().open()
    await Promise.resolve()
    expect(log).toEqual([])
    source().fire('error')
    source().open()
    await vi.waitFor(() => expect(log).toEqual(['missed', 'queue']))
  })

  it('drops a stream that only looks open after a long absence, but not after a short one', async () => {
    let time = 0
    const { api, source, visibility, calls } = makeApi(answers, { now: () => time, awayMs: 5000 })
    const missed = vi.fn()
    api.on('events:missed', missed)
    const first = source()
    first.open()

    setVisible(visibility, 'hidden')
    time = 4000
    setVisible(visibility, 'visible')
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(1))
    expect(FakeEventSource.instances).toHaveLength(1)

    setVisible(visibility, 'hidden')
    time = 10_000
    const before = calls.length
    setVisible(visibility, 'visible')
    expect(first.closed).toBe(true)
    expect(FakeEventSource.instances).toHaveLength(2)
    // The state is read once events can arrive again: what happens in between is not lost
    expect(calls).toHaveLength(before)
    source().open()
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(2))
  })

  it('keeps trying while the network is not back yet', async () => {
    let down = true
    const { api, source } = makeApi({
      ...answers,
      'queue:status': () => {
        if (down) throw new TypeError('Failed to fetch')
        return answers['queue:status']()
      }
    })
    const missed = vi.fn()
    api.on('events:missed', missed)
    source().open()
    source().fire('error')
    source().open()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(missed).not.toHaveBeenCalled()
    down = false
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(1))
  })

  it('gives up a request that never gets an answer and tries again', async () => {
    let asked = 0
    const fetchImpl = ((_url: string, init: RequestInit) => {
      if (++asked > 1) return Promise.resolve(answers['queue:status']())
      return new Promise((_, reject) =>
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      )
    }) as unknown as typeof fetch
    const { api, source } = makeApi({}, { fetch: fetchImpl, resyncTimeoutMs: 10 })
    const missed = vi.fn()
    api.on('events:missed', missed)
    source().open()
    source().fire('error')
    source().open()
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(1))
  })

  it('does not put an older status over an event that arrived meanwhile', async () => {
    let answer = (): void => {}
    const { api, source } = makeApi(
      {},
      {
        fetch: (() =>
          new Promise((resolve) => {
            answer = () => resolve(answers['queue:status']())
          })) as unknown as typeof fetch
      }
    )
    const missed = vi.fn()
    const queue = vi.fn()
    api.on('events:missed', missed)
    api.on('queue:changed', queue)
    source().open()
    source().fire('error')
    source().open()
    source().fire('queue:changed', '{"items":[],"running":true,"delayMs":1}')
    answer()
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(1))
    expect(queue.mock.calls).toEqual([[{ items: [], running: true, delayMs: 1 }]])
  })

  it('reads once more when asked again during a re-read', async () => {
    const { api, source, visibility } = makeApi(answers)
    const missed = vi.fn()
    api.on('events:missed', missed)
    source().open()
    setVisible(visibility, 'visible')
    setVisible(visibility, 'visible')
    setVisible(visibility, 'visible')
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(missed).toHaveBeenCalledTimes(2)
  })
})

describe('server client: an unreachable server', () => {
  function signals(): { log: string[]; connection: NonNullable<ServerApiOptions['connection']> } {
    const log: string[] = []
    return {
      log,
      connection: {
        streamOpened: () => log.push('open'),
        streamFailed: () => log.push('stream lost'),
        requestAnswered: () => log.push('answered'),
        requestFailed: () => log.push('failed')
      }
    }
  }

  it('turns a network failure into a readable error and reports it', async () => {
    const { log, connection } = signals()
    const { api } = makeApi(
      {
        'queue:status': () => {
          throw new TypeError('Failed to fetch')
        }
      },
      { connection, unreachableMessage: () => 'server is away' }
    )
    const error = await api.invoke('queue:status', undefined).catch((e) => e)
    expect(error).toBeInstanceOf(ServerUnreachableError)
    expect(error.message).toBe('server is away')
    expect(log).toEqual(['failed'])
  })

  it('treats the error page of a proxy the same way, but not an error of the server', async () => {
    const { log, connection } = signals()
    const { api } = makeApi(
      {
        'queue:status': () => new Response('<html>bad gateway</html>', { status: 502 }),
        'settings:get': json({ error: 'handler failed' }, 500)
      },
      { connection }
    )
    await expect(api.invoke('queue:status', undefined)).rejects.toBeInstanceOf(
      ServerUnreachableError
    )
    await expect(api.invoke('settings:get', { key: 'x' })).rejects.toThrow('handler failed')
    expect(log).toEqual(['failed', 'answered'])
  })

  it('reports the event stream and opens a new one on request', () => {
    const { log, connection } = signals()
    const { api, source } = makeApi(
      { 'queue:status': json({ result: { items: [] } }) },
      { connection }
    )
    const first = source()
    first.open()
    first.fire('error')
    expect(log).toEqual(['open', 'stream lost'])
    api.reconnect()
    expect(source()).not.toBe(first)
    expect(first.closed).toBe(true)
    source().open()
    expect(log).toEqual(['open', 'stream lost', 'open'])
  })
})
