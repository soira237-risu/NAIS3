// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HistoryItem, QueueItemState, QueueStatus } from '../src/shared/types'
import {
  bindGenerationEvents,
  useGenerationStore
} from '../src/renderer/src/stores/generation-store'

const image = (id: number): HistoryItem => ({ id, filePath: `/${id}.png` }) as HistoryItem
const queue = (...items: [string, QueueItemState, string?][]): QueueStatus => ({
  items: items.map(([id, state, filePath]) => ({ id, state, filePath, request: {} })),
  running: false,
  delayMs: 0
})

let images: HistoryItem[]
let calls: { channel: string; request: unknown }[]
let answer: (channel: string) => unknown
let handlers: Record<string, (payload: unknown) => void>

const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}
const lists = (): unknown[] =>
  calls.filter((c) => c.channel === 'images:list').map((c) => c.request)

beforeEach(() => {
  images = Array.from({ length: 300 }, (_, i) => image(300 - i))
  calls = []
  handlers = {}
  answer = () => ({ value: null })
  vi.stubGlobal('nais', undefined)
  window.nais = {
    invoke: async (channel: string, request: { limit: number; offset: number }) => {
      calls.push({ channel, request })
      if (channel !== 'images:list') return answer(channel)
      return {
        items: images.slice(request.offset, request.offset + request.limit),
        total: images.length,
        unfilteredTotal: images.length
      }
    },
    on: (channel: string, handler: (payload: unknown) => void) => {
      handlers[channel] = handler
      return () => {}
    }
  } as never
  useGenerationStore.setState({ history: [], historyTotal: 0, historyFilter: {}, queue: null })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('history after a finished image', () => {
  async function showAll(): Promise<void> {
    await useGenerationStore.getState().refreshHistory()
    while (useGenerationStore.getState().history.length < 300) {
      await useGenerationStore.getState().loadMoreHistory()
    }
    calls = []
  }
  const finish = async (id: number): Promise<void> => {
    handlers['queue:changed'](queue(['a', 'generating']))
    images = [image(id), ...images]
    handlers['queue:changed'](queue(['a', 'done', `/${id}.png`]))
    await settle()
  }

  it('reads one page and keeps the rows that were shown', async () => {
    const off = bindGenerationEvents()
    await showAll()
    const kept = useGenerationStore.getState().history[250]
    await finish(301)
    expect(lists()).toEqual([{ limit: 60, offset: 0 }])
    const { history, historyTotal, historyLoading } = useGenerationStore.getState()
    expect(history.map((i) => i.id)).toEqual(images.map((i) => i.id))
    expect(history[251]).toBe(kept)
    expect([historyTotal, historyLoading]).toEqual([301, false])
    off()
  })

  it('reads everything shown again when another window removed records', async () => {
    const off = bindGenerationEvents()
    await showAll()
    images = images.filter((i) => i.id !== 100)
    await finish(301)
    expect(lists()).toEqual([
      { limit: 60, offset: 0 },
      { limit: 300, offset: 0 }
    ])
    expect(useGenerationStore.getState().history.map((i) => i.id)).toEqual(images.map((i) => i.id))
    off()
  })

  it('does not join a page of a new filter to the rows of the old one', async () => {
    await showAll()
    useGenerationStore.setState({ historyFilter: { query: 'cat' } as never })
    await useGenerationStore.getState().refreshHistoryHead()
    expect(lists()).toEqual([{ limit: 300, offset: 0, filter: { query: 'cat' } }])
  })
})

describe('startup', () => {
  it('asks for everything at once instead of one after another', async () => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    answer = () => gate.then(() => ({ value: null }))
    const done = useGenerationStore.getState().hydrate()
    const asked = calls.map((c) => c.channel)
    expect(asked).toContain('queue:status')
    expect(asked).toContain('images:list')
    expect(calls.map((c) => (c.request as { key?: string } | undefined)?.key)).toEqual(
      expect.arrayContaining(['nai_tier', 'prompt_split_enabled', 'main_params'])
    )
    open()
    await done
    expect(useGenerationStore.getState().hydrated).toBe(true)
  })

  it('keeps a queue event that arrived while the older status was on its way', async () => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    answer = (channel) =>
      channel === 'queue:status'
        ? gate.then(() => queue(['a', 'generating']))
        : Promise.resolve({ value: null })
    const off = bindGenerationEvents()
    const done = useGenerationStore.getState().hydrate()
    await settle()
    handlers['queue:changed'](queue(['a', 'cancelled']))
    open()
    await done
    expect(useGenerationStore.getState().queue?.items[0].state).toBe('cancelled')
    off()
  })
})
