import { describe, expect, it, vi } from 'vitest'
import * as server from '../src/server/http/thumb-refs'
import * as client from '../src/renderer/src/server-client/thumb-cache'
import { createMemoryThumbCache } from './support/memory-thumb-cache'
import {
  createServerApi,
  type EventSourceLike,
  type ServerApiOptions,
  type ServerNaisApi
} from '../src/renderer/src/server-client/server-api'

// Card list thumbnails as references: the server side (src/server/http/thumb-refs.ts) and the
// web client side (server-client/thumb-cache.ts), joined by a fake server that answers exactly
// like the real routes do.

const picture = (seed: string): string => Buffer.from(seed.repeat(400)).toString('base64')

type Card = { id: number; name: string; thumbnail: string }

function cardList(cards: Card[]): { folders: unknown[]; items: Card[] } {
  return { folders: [{ id: 1, name: 'folder' }], items: cards }
}

describe('thumbnail references: server side', () => {
  it('agrees with the client on the header, prefix and channels', () => {
    expect(client.THUMB_REFS_HEADER).toBe(server.THUMB_REFS_HEADER)
    expect(client.THUMB_REF_PREFIX).toBe(server.THUMB_REF_PREFIX)
    expect([...client.THUMB_CHANNELS]).toEqual([...server.THUMB_CHANNELS])
  })

  it('replaces large thumbnails with references and finds them again by hash', () => {
    const list = cardList([
      { id: 1, name: 'a', thumbnail: picture('a') },
      { id: 2, name: 'no picture', thumbnail: '' },
      { id: 3, name: 'tiny', thumbnail: 'AAAA' },
      { id: 4, name: 'same as a', thumbnail: picture('a') }
    ])
    const { result, refs } = server.withThumbRefs(list)
    const items = (result as typeof list).items
    expect(refs).toBe(2)
    expect(items[0].thumbnail).toMatch(/^nais-thumb:[0-9a-f]{32}$/)
    expect(items[1].thumbnail).toBe('')
    expect(items[2].thumbnail).toBe('AAAA')
    expect(items[3].thumbnail).toBe(items[0].thumbnail)
    expect((result as typeof list).folders).toEqual(list.folders)
    // the original list is not changed
    expect(list.items[0].thumbnail).toBe(picture('a'))

    const hash = items[0].thumbnail.slice('nais-thumb:'.length)
    expect(server.isThumbHash(hash)).toBe(true)
    expect(server.pickThumbs(list, new Set([hash, 'f'.repeat(32)]))).toEqual({
      [hash]: picture('a')
    })
    // not a card list: left as it is
    expect(server.withThumbRefs({ count: 3 })).toEqual({ result: { count: 3 }, refs: 0 })
    expect(server.withThumbRefs(undefined)).toEqual({ result: undefined, refs: 0 })
  })
})

type FakeServer = {
  fetch: typeof fetch
  calls: { url: string; refs: boolean; hashes?: number }[]
  set: (next: Card[]) => void
}

/** No events in these tests */
const silentEvents = (): EventSourceLike => ({
  readyState: 0,
  addEventListener: () => undefined,
  close: () => undefined
})

/** A fake server with the real invoke/thumbs behaviour over a mutable card list. */
function fakeServer(initial: Card[]): FakeServer {
  let cards = initial
  const calls: { url: string; refs: boolean; hashes?: number }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (url === '/api/thumbs') {
      const body = JSON.parse(String(init.body)) as { channel: string; hashes: string[] }
      calls.push({ url, refs: false, hashes: body.hashes.length })
      const thumbs = server.pickThumbs(cardList(cards), new Set(body.hashes))
      return new Response(JSON.stringify({ thumbs }), { status: 200 })
    }
    const refs = headers.get('x-nais-thumb-refs') === '1'
    calls.push({ url, refs })
    const result = refs ? server.withThumbRefs(cardList(cards)).result : cardList(cards)
    return new Response(JSON.stringify({ result }), {
      status: 200,
      headers: refs ? { 'x-nais-thumb-refs': '1' } : {}
    })
  }) as unknown as typeof fetch
  return {
    fetch: fetchImpl,
    calls,
    set: (next: Card[]) => {
      cards = next
    }
  }
}

function api(fake: FakeServer, thumbCache: ServerApiOptions['thumbCache']): ServerNaisApi {
  return createServerApi({
    fetch: fake.fetch,
    createEventSource: silentEvents,
    clientId: 'client-1',
    thumbCache
  })
}

describe('thumbnail references: web client', () => {
  it('fetches only the thumbnails it does not keep yet and returns the full list', async () => {
    const cards: Card[] = [
      { id: 1, name: 'a', thumbnail: picture('a') },
      { id: 2, name: 'b', thumbnail: picture('b') },
      { id: 3, name: 'none', thumbnail: '' }
    ]
    const fake = fakeServer(cards)
    const cache = createMemoryThumbCache()

    // First load: everything comes once, through /api/thumbs
    const first = await api(fake, cache).invoke('chars:list', undefined)
    expect(first).toEqual(cardList(cards))
    expect(fake.calls).toEqual([
      { url: '/api/invoke/chars%3Alist', refs: true },
      { url: '/api/thumbs', refs: false, hashes: 2 }
    ])
    expect(cache.size()).toBe(2)

    // A later page load: the list only, thumbnails from the browser
    fake.calls.length = 0
    expect(await api(fake, cache).invoke('chars:list', undefined)).toEqual(cardList(cards))
    expect(fake.calls).toEqual([{ url: '/api/invoke/chars%3Alist', refs: true }])

    // One card got a new picture and one was deleted: only the new picture is fetched, the
    // deleted one's and the replaced picture are forgotten
    const next: Card[] = [{ ...cards[0], thumbnail: picture('c') }, cards[2]]
    fake.set(next)
    fake.calls.length = 0
    expect(await api(fake, cache).invoke('chars:list', undefined)).toEqual(cardList(next))
    expect(fake.calls).toEqual([
      { url: '/api/invoke/chars%3Alist', refs: true },
      { url: '/api/thumbs', refs: false, hashes: 1 }
    ])
    await vi.waitFor(() => expect(cache.size()).toBe(1))
  })

  it('keeps each list channel apart', async () => {
    const fake = fakeServer([{ id: 1, name: 'a', thumbnail: picture('a') }])
    const cache = createMemoryThumbCache()
    await api(fake, cache).invoke('chars:list', undefined)
    await api(fake, cache).invoke('vibes:list', undefined)
    expect(fake.calls.filter((call) => call.url === '/api/thumbs')).toHaveLength(2)
    // Forgetting old chars thumbnails leaves the vibes ones
    await cache.retain('chars:list', new Set())
    fake.calls.length = 0
    await api(fake, cache).invoke('vibes:list', undefined)
    expect(fake.calls.filter((call) => call.url === '/api/thumbs')).toHaveLength(0)
  })

  it('falls back to the plain list when a thumbnail vanished or the cache fails', async () => {
    const cards: Card[] = [{ id: 1, name: 'a', thumbnail: picture('a') }]
    const fake = fakeServer(cards)
    // The picture changes between the list and the thumbnail request
    const vanishing = createMemoryThumbCache()
    const original = fake.fetch
    const racing = (async (url: string, init: RequestInit) => {
      if (url === '/api/thumbs') fake.set([{ ...cards[0], thumbnail: picture('z') }])
      return original(url, init)
    }) as unknown as typeof fetch
    const raced = await createServerApi({
      fetch: racing,
      createEventSource: silentEvents,
      thumbCache: vanishing
    }).invoke('chars:list', undefined)
    expect(raced).toEqual(cardList([{ ...cards[0], thumbnail: picture('z') }]))
    expect(fake.calls.at(-1)).toEqual({ url: '/api/invoke/chars%3Alist', refs: false })

    // A broken store: the answer still arrives, inline
    fake.set(cards)
    fake.calls.length = 0
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken: client.ThumbCache = {
      get: () => Promise.reject(new Error('quota')),
      put: () => Promise.resolve(),
      retain: () => Promise.resolve()
    }
    expect(await api(fake, broken).invoke('chars:list', undefined)).toEqual(cardList(cards))
    expect(fake.calls.at(-1)).toEqual({ url: '/api/invoke/chars%3Alist', refs: false })
    warn.mockRestore()
  })

  it('asks for inline thumbnails without a cache, and leaves other channels alone', async () => {
    const cards: Card[] = [{ id: 1, name: 'a', thumbnail: picture('a') }]
    const fake = fakeServer(cards)
    expect(await api(fake, null).invoke('chars:list', undefined)).toEqual(cardList(cards))
    expect(await api(fake, Promise.resolve(null)).invoke('chars:list', undefined)).toEqual(
      cardList(cards)
    )
    expect(fake.calls.every((call) => !call.refs)).toBe(true)

    fake.calls.length = 0
    await api(fake, createMemoryThumbCache()).invoke('frags:list', undefined)
    expect(fake.calls).toEqual([{ url: '/api/invoke/frags%3Alist', refs: false }])
  })

  it('reports no IndexedDB as no cache', async () => {
    await expect(client.openIndexedDbThumbCache(undefined)).resolves.toBeNull()
    const refusing = {
      open: () => {
        throw new Error('blocked')
      }
    } as unknown as IDBFactory
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(client.openIndexedDbThumbCache(refusing)).resolves.toBeNull()
    warn.mockRestore()
  })
})
