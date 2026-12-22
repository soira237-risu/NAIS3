// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import type { Scene, SceneImage, ScenePreset } from '../src/shared/types'
import { bindSceneEvents, useScenesStore } from '../src/renderer/src/stores/scenes-store'

// A phone that slept while the queue ran gets no scenes:changed for the images made meanwhile

const image = (id: number): SceneImage => ({ id, filePath: `/${id}.png` }) as SceneImage
const scene = (imageCount: number): Scene =>
  ({ id: 1, presetId: 1, imageCount, thumbnailUrl: `/thumb-${imageCount}` }) as Scene

const invoke = vi.fn(async (channel: string) => {
  if (channel === 'scenes:list') return { items: [scene(4)] }
  if (channel === 'scenes:reservedTotal') return { total: 0 }
  if (channel === 'scenes:images') return { items: [4, 3, 2, 1].map(image), total: 4 }
  throw new Error(`Unexpected invocation: ${channel}`)
})
let missed: () => void

beforeEach(() => {
  invoke.mockClear()
  window.nais = {
    invoke,
    on: (channel: string, listener: () => void) => {
      if (channel === 'events:missed') missed = listener
      return () => {}
    }
  } as unknown as NaisApi
  useScenesStore.setState({
    presets: [{ id: 1 } as ScenePreset],
    activePresetId: 1,
    scenes: [scene(1)],
    selectedId: null,
    images: [],
    imagesTotal: 0,
    favoritesOnly: false
  })
})

it('reads the scene list again', async () => {
  const unbind = bindSceneEvents()
  missed()
  await vi.waitFor(() =>
    expect(useScenesStore.getState().scenes[0]).toMatchObject({
      imageCount: 4,
      thumbnailUrl: '/thumb-4'
    })
  )
  expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('scenes:images')
  unbind()
})

it('reads the images of the open scene again', async () => {
  useScenesStore.setState({ selectedId: 1, images: [image(1)], imagesTotal: 1 })
  const unbind = bindSceneEvents()
  missed()
  await vi.waitFor(() => expect(useScenesStore.getState().imagesTotal).toBe(4))
  expect(useScenesStore.getState().images.map((i) => i.id)).toEqual([4, 3, 2, 1])
  unbind()
})

it('reads nothing before the scene screen was opened', () => {
  useScenesStore.setState({ presets: [], scenes: [] })
  const unbind = bindSceneEvents()
  missed()
  expect(invoke).not.toHaveBeenCalled()
  unbind()
})
