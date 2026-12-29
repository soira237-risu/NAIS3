// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueueStatus, Scene, SceneImage } from '../src/shared/types'
import { SceneDetail } from '../src/renderer/src/components/scene-detail'
import { useGenerationStore } from '../src/renderer/src/stores/generation-store'
import { useScenesStore } from '../src/renderer/src/stores/scenes-store'
import { useLanguageStore } from '../src/renderer/src/lib/i18n'
import type { NaisApi } from '../src/preload'

const SCENE: Scene = {
  id: 7,
  presetId: 1,
  name: 'Scene',
  prompt: '',
  negativePrompt: '',
  width: 832,
  height: 1216,
  reserveCount: 0,
  reserves: {},
  thumbnail: '',
  thumbnailPath: '',
  imageCount: 1,
  hasFavorite: false
}

const image = (id: number): SceneImage => ({
  id,
  filePath: `/scene/${id}.png`,
  thumbnail: '',
  seed: null,
  favorite: false
})

function queue(generating: boolean): QueueStatus {
  return {
    items: [
      {
        id: 'q1',
        state: generating ? 'generating' : 'done',
        request: { sceneId: SCENE.id } as QueueStatus['items'][number]['request']
      }
    ],
    running: generating,
    delayMs: 0
  }
}

const streamSrcs = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('img')]
    .map((img) => img.getAttribute('src') ?? '')
    .filter((src) => src.startsWith('data:image/png'))

describe('SceneDetail streaming tile', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.nais = {
      invoke: vi.fn(async () => ({ counts: [], items: [], total: 0 }))
    } as unknown as NaisApi
    useLanguageStore.setState({ lang: 'en' })
    useScenesStore.setState({ images: [image(1)], imagesTotal: 1, imagesLoading: false })
    useGenerationStore.setState({ queue: queue(true), previewPng: null })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it('shows the latest frame while streaming and holds it after streaming ends', async () => {
    await act(async () => root.render(h(SceneDetail, { scene: SCENE })))
    expect(streamSrcs(container)).toEqual([])

    await act(async () => useGenerationStore.setState({ previewPng: 'AAA' }))
    expect(streamSrcs(container)).toEqual(['data:image/png;base64,AAA'])

    await act(async () => useGenerationStore.setState({ previewPng: 'BBB' }))
    expect(streamSrcs(container)).toEqual(['data:image/png;base64,BBB'])

    // Item finished: the store clears the frame, the tile keeps the last one until the image loads
    await act(async () => useGenerationStore.setState({ queue: queue(false), previewPng: null }))
    expect(streamSrcs(container)).toEqual(['data:image/png;base64,BBB'])
  })

  it('keeps the held frame in a scene with no images until the finished image arrives', async () => {
    useScenesStore.setState({ images: [], imagesTotal: 0, imagesLoading: false })
    await act(async () => root.render(h(SceneDetail, { scene: { ...SCENE, imageCount: 0 } })))
    await act(async () => useGenerationStore.setState({ previewPng: 'AAA' }))

    // Item finished but the scene's image list has not reloaded yet: the grid must stay mounted
    await act(async () => useGenerationStore.setState({ queue: queue(false), previewPng: null }))
    expect(streamSrcs(container)).toEqual(['data:image/png;base64,AAA'])

    // Reload starts: the same tile (and its held frame) survives
    await act(async () => useScenesStore.setState({ imagesLoading: true }))
    expect(streamSrcs(container)).toEqual(['data:image/png;base64,AAA'])
  })
})
