// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import type { Scene, SceneImage } from '../src/shared/types'
import { bindSceneEvents, useScenesStore } from '../src/renderer/src/stores/scenes-store'

function scene(id: number, patch: Partial<Scene> = {}): Scene {
  return {
    id,
    presetId: 1,
    name: `scene ${id}`,
    prompt: '',
    negativePrompt: '',
    width: 832,
    height: 1216,
    reserveCount: 0,
    reserves: {},
    thumbnailUrl: `thumb-${id}-old`,
    thumbnailPath: `/old/${id}.png`,
    imageCount: 1,
    hasFavorite: false,
    ...patch
  }
}

let listeners: Map<string, (payload: never) => void>
let cards: Map<number, Scene | null>
let list: Scene[]
let invoke: ReturnType<typeof vi.fn>

beforeEach(() => {
  listeners = new Map()
  cards = new Map()
  list = []
  invoke = vi.fn(async (channel: string, request?: { id?: number }) => {
    if (channel === 'scenes:get') return { scene: cards.get(request!.id!) ?? null }
    if (channel === 'scenes:list') return { items: list }
    if (channel === 'scenes:reservedTotal') return { total: 0 }
    if (channel === 'images:setFavorite' || channel === 'images:delete') return undefined
    if (channel === 'images:list') return { items: [], total: 0, unfilteredTotal: 0 }
    throw new Error(`Unexpected invocation: ${channel}`)
  })
  window.nais = {
    invoke,
    on: (channel: string, listener: (payload: never) => void) => {
      listeners.set(channel, listener)
      return () => listeners.delete(channel)
    }
  } as unknown as NaisApi
  useScenesStore.setState({
    activePresetId: 1,
    scenes: [scene(1), scene(2), scene(3)],
    selectedId: null,
    images: [],
    imagesTotal: 0,
    favoritesOnly: false
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const calls = (channel: string): unknown[][] => invoke.mock.calls.filter(([c]) => c === channel)

function imageDone(sceneId: number): void {
  listeners.get('scenes:changed')!({ sceneId, filePath: `/new/${sceneId}.png` } as never)
}

it('reads only the changed card after a scene image, keeping the other card objects', async () => {
  vi.useFakeTimers()
  const unbind = bindSceneEvents()
  try {
    const before = useScenesStore.getState().scenes
    cards.set(
      2,
      scene(2, { thumbnailUrl: 'thumb-2-new', thumbnailPath: '/new/2.png', imageCount: 2 })
    )
    imageDone(2)
    // optimistic: the new original shows at once
    expect(useScenesStore.getState().scenes[1]).toMatchObject({ thumbnailUrl: '', imageCount: 2 })
    await vi.advanceTimersByTimeAsync(300)
    await vi.waitFor(() =>
      expect(useScenesStore.getState().scenes[1].thumbnailUrl).toBe('thumb-2-new')
    )
    const after = useScenesStore.getState().scenes
    expect(after[0]).toBe(before[0])
    expect(after[2]).toBe(before[2])
    expect(after[1]).toMatchObject({ imageCount: 2, thumbnailPath: '/new/2.png' })
    expect(calls('scenes:get')).toEqual([['scenes:get', { id: 2 }]])
    expect(calls('scenes:list')).toHaveLength(0)
  } finally {
    unbind()
  }
})

it('coalesces the scenes changed within the debounce into one card read each', async () => {
  vi.useFakeTimers()
  const unbind = bindSceneEvents()
  try {
    cards.set(1, scene(1, { imageCount: 3 }))
    cards.set(3, scene(3, { imageCount: 2 }))
    imageDone(1)
    imageDone(3)
    imageDone(1)
    await vi.advanceTimersByTimeAsync(300)
    await vi.waitFor(() => expect(useScenesStore.getState().scenes[2].imageCount).toBe(2))
    expect(useScenesStore.getState().scenes[0].imageCount).toBe(3)
    expect(calls('scenes:get').map(([, r]) => r)).toEqual([{ id: 1 }, { id: 3 }])
    expect(calls('scenes:list')).toHaveLength(0)
  } finally {
    unbind()
  }
})

it('leaves the list alone for a scene of another preset (reserved generation of every preset)', async () => {
  cards.set(9, scene(9, { presetId: 2 }))
  const before = useScenesStore.getState().scenes
  await useScenesStore.getState().refreshScenes([9])
  expect(useScenesStore.getState().scenes).toBe(before)
  expect(calls('scenes:list')).toHaveLength(0)
})

it.each([
  ['a shown scene is gone', () => cards.set(2, null), 2],
  ['a shown scene moved to another preset', () => cards.set(2, scene(2, { presetId: 2 })), 2],
  ['a scene of this preset is not shown yet', () => cards.set(7, scene(7)), 7]
])('reads the whole list when %s', async (_name, arrange, id) => {
  arrange()
  list = [scene(1), scene(3)]
  await useScenesStore.getState().refreshScenes([id])
  await vi.waitFor(() => expect(calls('scenes:list')).toHaveLength(1))
  expect(useScenesStore.getState().scenes.map((s) => s.id)).toEqual([1, 3])
})

it('reads the whole list when a card read fails', async () => {
  list = [scene(1, { imageCount: 5 }), scene(2), scene(3)]
  invoke.mockImplementationOnce(async () => {
    throw new Error('offline')
  })
  await useScenesStore.getState().refreshScenes([1])
  expect(calls('scenes:list')).toHaveLength(1)
  expect(useScenesStore.getState().scenes[0].imageCount).toBe(5)
})

it('reads the whole list for many cards at once', async () => {
  list = [scene(1), scene(2), scene(3)]
  await useScenesStore.getState().refreshScenes(Array.from({ length: 21 }, (_, i) => i + 1))
  expect(calls('scenes:get')).toHaveLength(0)
  expect(calls('scenes:list')).toHaveLength(1)
})

it('reads the card after a list read that is still on its way, not a second list', async () => {
  let answer!: (value: { items: Scene[] }) => void
  invoke.mockImplementationOnce(
    () => new Promise<{ items: Scene[] }>((resolve) => (answer = resolve))
  )
  const pending = useScenesStore.getState().load()
  cards.set(1, scene(1, { imageCount: 9 }))
  const refresh = useScenesStore.getState().refreshScenes([1])
  await Promise.resolve()
  expect(calls('scenes:get')).toHaveLength(0) // waits for the list answer first
  answer({ items: [scene(1), scene(2), scene(3)] }) // answered from before the change
  await Promise.all([pending, refresh])
  expect(calls('scenes:list')).toHaveLength(1)
  expect(calls('scenes:get')).toHaveLength(1)
  expect(useScenesStore.getState().scenes[0].imageCount).toBe(9)
})

it('drops a card answer when a list read started after it', async () => {
  let answer!: (value: { scene: Scene }) => void
  invoke.mockImplementationOnce(
    () => new Promise<{ scene: Scene }>((resolve) => (answer = resolve))
  )
  const refresh = useScenesStore.getState().refreshScenes([1])
  list = [scene(1, { imageCount: 4 }), scene(2), scene(3)]
  await useScenesStore.getState().load()
  answer({ scene: scene(1, { imageCount: 3 }) })
  await refresh
  expect(useScenesStore.getState().scenes[0].imageCount).toBe(4)
})

it('keeps the newer card when two reads of the same scene answer out of order', async () => {
  const answers: ((value: { scene: Scene }) => void)[] = []
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'scenes:get')
      return new Promise<{ scene: Scene }>((resolve) => answers.push(resolve))
    return { total: 0 }
  })
  const first = useScenesStore.getState().refreshScenes([1])
  const second = useScenesStore.getState().refreshScenes([1])
  answers[1]({ scene: scene(1, { imageCount: 3 }) })
  await second
  answers[0]({ scene: scene(1, { imageCount: 2 }) })
  await first
  expect(useScenesStore.getState().scenes[0].imageCount).toBe(3)
})

it('refreshes only the open scene card after a favorite toggle or an image delete', async () => {
  useScenesStore.setState({
    selectedId: 2,
    images: [{ id: 50, filePath: '/50.png', seed: 1, favorite: false } as SceneImage],
    imagesTotal: 1
  })
  cards.set(2, scene(2, { hasFavorite: true, thumbnailUrl: 'thumb-50' }))
  await useScenesStore.getState().toggleFavorite(50)
  expect(useScenesStore.getState().scenes[1]).toMatchObject({ hasFavorite: true })
  cards.set(2, scene(2, { imageCount: 0, thumbnailUrl: '' }))
  await useScenesStore.getState().deleteImage(50)
  expect(useScenesStore.getState().scenes[1]).toMatchObject({ imageCount: 0, thumbnailUrl: '' })
  expect(calls('scenes:get')).toHaveLength(2)
  expect(calls('scenes:list')).toHaveLength(0)
})
