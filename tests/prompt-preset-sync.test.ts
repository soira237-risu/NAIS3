// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import type { PresetParams, PromptPreset, ScenePreset } from '../src/shared/types'
import { PromptPresetBar } from '../src/renderer/src/components/prompt-preset-bar'
import { useLanguageStore } from '../src/renderer/src/lib/i18n'
import { DEFAULT_REQUEST, useGenerationStore } from '../src/renderer/src/stores/generation-store'
import {
  ACTIVE_PROMPT_PRESET_KEY,
  applyPromptPreset,
  bindPromptPresetEvents,
  clearPendingPresetSync,
  pickPresetParams,
  resolveLoadedActivePresetId,
  usePromptPresetsStore
} from '../src/renderer/src/stores/prompt-presets-store'
import { ACTIVE_SCENE_PRESET_KEY, useScenesStore } from '../src/renderer/src/stores/scenes-store'

const BASE_PARAMS: PresetParams = pickPresetParams(DEFAULT_REQUEST)

function makePreset(
  id: number,
  name: string,
  prompt: string,
  negativePrompt = '',
  params: PresetParams | null = BASE_PARAMS
): PromptPreset {
  return { id, name, prompt, negativePrompt, params, promptParts: null }
}

interface FakeBackend {
  settings: Map<string, string>
  promptPresets: PromptPreset[]
  scenePresets: ScenePreset[]
  calls: { channel: string; req: unknown }[]
  listeners: Map<string, Set<(payload: unknown) => void>>
  updateDelay?: () => Promise<void>
}

function installFakeBackend(init?: Partial<Pick<FakeBackend, 'promptPresets' | 'scenePresets'>>): FakeBackend {
  const backend: FakeBackend = {
    settings: new Map(),
    promptPresets: (init?.promptPresets ?? []).map((p) => structuredClone(p)),
    scenePresets: (init?.scenePresets ?? []).map((p) => structuredClone(p)),
    calls: [],
    listeners: new Map()
  }

  const invoke = vi.fn(async (channel: string, req: Record<string, unknown> | undefined) => {
    backend.calls.push({ channel, req })
    if (channel === 'settings:get') {
      return { value: backend.settings.get(String(req?.key)) ?? null }
    }
    if (channel === 'settings:set') {
      backend.settings.set(String(req?.key), String(req?.value))
      return undefined
    }
    if (channel === 'promptPresets:list') {
      return { items: backend.promptPresets.map((p) => structuredClone(p)) }
    }
    if (channel === 'promptPresets:update') {
      if (backend.updateDelay) await backend.updateDelay()
      const target = backend.promptPresets.find((p) => p.id === req?.id)
      if (target && req?.patch && typeof req.patch === 'object') {
        Object.assign(target, structuredClone(req.patch))
      }
      return undefined
    }
    if (channel === 'scenePresets:list') {
      return { items: backend.scenePresets.map((p) => structuredClone(p)) }
    }
    if (channel === 'scenes:list') return { items: [] }
    if (channel === 'scenes:reservedTotal') return { total: 0 }
    if (channel === 'queue:status') return { items: [], running: false, delayMs: 600 }
    if (channel === 'queue:enqueue') return { ids: ['job-1'] }
    if (channel === 'images:list') return { items: [], total: 0, unfilteredTotal: 0 }
    if (channel === 'search:indexStatus') return { indexed: 0, total: 0, indexing: false }
    if (channel === 'nai:balance') return { anlas: 0, tier: 'opus' }
    return undefined
  })

  window.nais = {
    invoke,
    on: (channel: string, listener: (payload: unknown) => void) => {
      let set = backend.listeners.get(channel)
      if (!set) {
        set = new Set()
        backend.listeners.set(channel, set)
      }
      set.add(listener)
      return () => set.delete(listener)
    }
  } as unknown as NaisApi

  return backend
}

function resetStores(): void {
  clearPendingPresetSync()
  localStorage.clear()
  useLanguageStore.setState({ lang: 'en' })
  useGenerationStore.setState({
    request: { ...DEFAULT_REQUEST },
    hydrated: false,
    promptSplitEnabled: false,
    seedLocked: false,
    batchCount: 1,
    queue: null,
    viewingFilePath: null
  })
  usePromptPresetsStore.setState({
    presets: [],
    loaded: false,
    activeId: null
  })
  useScenesStore.setState({
    presets: [],
    activePresetId: 1,
    scenes: [],
    selectedId: null
  })
}

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  resetStores()
})

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount())
    root = null
  }
  container?.remove()
  container = null
  clearPendingPresetSync()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('resolveLoadedActivePresetId', () => {
  const p1 = makePreset(1, 'Portrait', '1girl, red dress', 'lowres')
  const p2 = makePreset(2, 'Landscape', 'scenery, mountains', 'blurry')

  it('prefers the server settings active preset over stale browser localStorage', () => {
    expect(
      resolveLoadedActivePresetId([p1, p2], '2', '1', {
        prompt: p2.prompt,
        negativePrompt: p2.negativePrompt
      })
    ).toEqual({ activeId: 2, shouldPersist: false })
  })

  it('heals a desynced stored active preset when main_params uniquely matches another preset', () => {
    expect(
      resolveLoadedActivePresetId([p1, p2], '1', '1', {
        prompt: p2.prompt,
        negativePrompt: p2.negativePrompt
      })
    ).toEqual({ activeId: 2, shouldPersist: true })
  })

  it('keeps the stored active preset when main_params has unsaved edits not matching any other preset', () => {
    expect(
      resolveLoadedActivePresetId([p1, p2], '1', null, {
        prompt: '1girl, red dress, smiling',
        negativePrompt: 'lowres'
      })
    ).toEqual({ activeId: 1, shouldPersist: false })
  })

  it('migrates safely when server setting is absent, rejecting stale localStorage that disagrees with main_params', () => {
    // Stale browser localStorage says 1, but server main_params has preset 2's tags
    expect(
      resolveLoadedActivePresetId([p1, p2], null, '1', {
        prompt: p2.prompt,
        negativePrompt: p2.negativePrompt
      })
    ).toEqual({ activeId: 2, shouldPersist: true })

    // Stale browser localStorage says 1, and main_params has custom prompt matching neither preset
    expect(
      resolveLoadedActivePresetId([p1, p2], null, '1', {
        prompt: '1boy, completely custom',
        negativePrompt: ''
      })
    ).toEqual({ activeId: null, shouldPersist: true })
  })
})

describe('prompt preset persistence and sync across browsers', () => {
  it('restores the previously used preset from server settings even in a fresh browser with empty or stale localStorage', async () => {
    const p1 = makePreset(1, 'Preset A', '1girl, blue hair')
    const p2 = makePreset(2, 'Preset B', '1boy, silver armor')
    const backend = installFakeBackend({ promptPresets: [p1, p2] })

    // Browser A hydrates and switches to Preset B
    backend.settings.set('main_params', JSON.stringify({ ...DEFAULT_REQUEST, prompt: p1.prompt }))
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()
    expect(usePromptPresetsStore.getState().activeId).toBe(1)

    await applyPromptPreset(2)
    expect(backend.settings.get(ACTIVE_PROMPT_PRESET_KEY)).toBe('2')
    expect(JSON.parse(backend.settings.get('main_params')!).prompt).toBe('1boy, silver armor')

    // Simulate opening in Browser B whose localStorage still had old preset 1
    resetStores()
    localStorage.setItem(ACTIVE_PROMPT_PRESET_KEY, '1')
    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()

    expect(usePromptPresetsStore.getState().activeId).toBe(2)
    expect(useGenerationStore.getState().request.prompt).toBe('1boy, silver armor')
  })

  it('does not silently overwrite the active preset on mount when request differs', async () => {
    vi.useFakeTimers()
    const p1 = makePreset(1, 'Preset A', '1girl, original tags')
    const backend = installFakeBackend({ promptPresets: [p1] })
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    backend.settings.set(
      'main_params',
      JSON.stringify({ ...DEFAULT_REQUEST, prompt: '1girl, unsaved edits' })
    )

    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(h(PromptPresetBar)))

    await vi.advanceTimersByTimeAsync(1000)

    // Mounting alone must never overwrite preset 1 in the database
    expect(backend.calls.filter((c) => c.channel === 'promptPresets:update')).toHaveLength(0)
    expect(backend.promptPresets[0].prompt).toBe('1girl, original tags')

    // An actual subsequent user edit still auto-saves after debounce
    await act(async () => {
      useGenerationStore.getState().patchRequest({ prompt: '1girl, explicitly edited' })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })

    expect(backend.promptPresets[0].prompt).toBe('1girl, explicitly edited')
  })

  it('persists main_params immediately on preset switch and flushes pending edits on generate without stale debounce clobber', async () => {
    vi.useFakeTimers()
    const p1 = makePreset(1, 'Preset A', 'tag_a')
    const p2 = makePreset(2, 'Preset B', 'tag_b')
    const backend = installFakeBackend({ promptPresets: [p1, p2] })
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    backend.settings.set('main_params', JSON.stringify({ ...DEFAULT_REQUEST, prompt: 'tag_a' }))

    const unbind = bindPromptPresetEvents()
    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(h(PromptPresetBar)))

    // Switch to Preset B: main_params must be written immediately (before 400ms timer)
    await act(async () => {
      await applyPromptPreset(2)
    })
    expect(JSON.parse(backend.settings.get('main_params')!).prompt).toBe('tag_b')
    expect(backend.settings.get(ACTIVE_PROMPT_PRESET_KEY)).toBe('2')

    // Edit Preset B and hit Generate within 100ms (before 400ms/500ms debounce)
    await act(async () => {
      useGenerationStore.getState().patchRequest({ prompt: 'tag_b, edited' })
    })
    await vi.advanceTimersByTimeAsync(100)
    await act(async () => {
      await useGenerationStore.getState().generate()
    })

    // Both main_params and preset 2 must already contain the edited tags
    expect(JSON.parse(backend.settings.get('main_params')!).prompt).toBe('tag_b, edited')
    expect(backend.promptPresets.find((p) => p.id === 2)?.prompt).toBe('tag_b, edited')

    // Advancing past the old 400ms/500ms debounce must not clobber with stale seed/params
    const seedAfterGenerate = JSON.parse(backend.settings.get('main_params')!).seed
    await vi.advanceTimersByTimeAsync(1000)
    expect(JSON.parse(backend.settings.get('main_params')!).seed).toBe(seedAfterGenerate)
    unbind()
  })

  it('flushes pending main_params and active preset edits on pagehide', async () => {
    vi.useFakeTimers()
    const p1 = makePreset(1, 'Preset A', 'tag_a')
    const backend = installFakeBackend({ promptPresets: [p1] })
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    backend.settings.set('main_params', JSON.stringify({ ...DEFAULT_REQUEST, prompt: 'tag_a' }))

    const unbind = bindPromptPresetEvents()
    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(h(PromptPresetBar)))

    await act(async () => {
      useGenerationStore.getState().patchRequest({ prompt: 'tag_a, before close' })
    })
    // Before debounce timers expire, browser hides/unloads the page
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'))
    })

    expect(JSON.parse(backend.settings.get('main_params')!).prompt).toBe('tag_a, before close')
    expect(backend.promptPresets[0].prompt).toBe('tag_a, before close')
    unbind()
  })

  it('applies a preset only once when tapped and clicked in PromptPresetBar', async () => {
    const p1 = makePreset(1, 'Preset A', 'tag_a')
    const p2 = makePreset(2, 'Preset B', 'tag_b')
    const backend = installFakeBackend({ promptPresets: [p1, p2] })
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    backend.settings.set('main_params', JSON.stringify({ ...DEFAULT_REQUEST, prompt: 'tag_a' }))

    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(h(PromptPresetBar)))

    // Open the preset dropdown
    const trigger = container.querySelector('button')!
    await act(async () => {
      trigger.click()
    })

    const label = [...document.body.querySelectorAll('span')].find(
      (el) => el.textContent === 'Preset B'
    )!
    const row = label.closest('div')!
    backend.calls.length = 0

    // Real browsers emit pointerdown -> pointerup -> click on a tap/click
    await act(async () => {
      row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
      row.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
    })

    expect(usePromptPresetsStore.getState().activeId).toBe(2)
    expect(useGenerationStore.getState().request.prompt).toBe('tag_b')
    const activeWrites = backend.calls.filter(
      (c) =>
        c.channel === 'settings:set' &&
        (c.req as { key?: string } | undefined)?.key === ACTIVE_PROMPT_PRESET_KEY
    )
    expect(activeWrites).toHaveLength(1)
  })

  it('guards concurrent preset switches so only the latest chosen preset wins', async () => {
    const p1 = makePreset(1, 'Preset A', 'tag_a')
    const p2 = makePreset(2, 'Preset B', 'tag_b')
    const p3 = makePreset(3, 'Preset C', 'tag_c')
    const backend = installFakeBackend({ promptPresets: [p1, p2, p3] })
    let releaseFirst!: () => void
    let firstBlocked = false
    backend.updateDelay = () => {
      if (firstBlocked) return Promise.resolve()
      firstBlocked = true
      return new Promise((resolve) => {
        releaseFirst = resolve
      })
    }
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    backend.settings.set('main_params', JSON.stringify({ ...DEFAULT_REQUEST, prompt: 'tag_a_dirty' }))

    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()

    const firstSwitch = applyPromptPreset(2)
    const secondSwitch = applyPromptPreset(3)
    releaseFirst()
    await Promise.all([firstSwitch, secondSwitch])

    expect(usePromptPresetsStore.getState().activeId).toBe(3)
    expect(useGenerationStore.getState().request.prompt).toBe('tag_c')
  })

  it('catches up on events:missed when another browser switched presets, while preserving unsaved local edits', async () => {
    const p1 = makePreset(1, 'Preset A', 'tag_a')
    const p2 = makePreset(2, 'Preset B', 'tag_b')
    const backend = installFakeBackend({ promptPresets: [p1, p2] })
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    backend.settings.set('main_params', JSON.stringify({ ...DEFAULT_REQUEST, prompt: 'tag_a' }))

    const unbind = bindPromptPresetEvents()
    await useGenerationStore.getState().hydrate()
    await usePromptPresetsStore.getState().load()

    // Another browser switched to Preset B and updated its tags on the server
    backend.promptPresets[1].prompt = 'tag_b, updated_remotely'
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '2')
    backend.settings.set(
      'main_params',
      JSON.stringify({ ...DEFAULT_REQUEST, prompt: 'tag_b, updated_remotely' })
    )

    for (const listener of backend.listeners.get('events:missed') ?? []) listener({})
    await vi.waitFor(() => {
      expect(usePromptPresetsStore.getState().activeId).toBe(2)
      expect(useGenerationStore.getState().request.prompt).toBe('tag_b, updated_remotely')
    })

    // When local edits are pending (unsaved), events:missed must NOT clobber them
    useGenerationStore.getState().patchRequest({ prompt: 'local unsaved typing' })
    backend.settings.set(ACTIVE_PROMPT_PRESET_KEY, '1')
    backend.settings.set('main_params', JSON.stringify({ ...DEFAULT_REQUEST, prompt: 'tag_a' }))
    for (const listener of backend.listeners.get('events:missed') ?? []) listener({})
    await Promise.resolve()
    await Promise.resolve()

    expect(useGenerationStore.getState().request.prompt).toBe('local unsaved typing')
    expect(usePromptPresetsStore.getState().activeId).toBe(2)
    unbind()
  })

  it('normalizes stale promptParts on hydrate when split prompt mode is enabled', async () => {
    const backend = installFakeBackend()
    backend.settings.set('prompt_split_enabled', '1')
    backend.settings.set(
      'main_params',
      JSON.stringify({
        ...DEFAULT_REQUEST,
        prompt: '1girl, current tags',
        promptParts: { base: '1girl, stale old tags', additional: 'stale', detail: '' }
      })
    )

    await useGenerationStore.getState().hydrate()

    expect(useGenerationStore.getState().request.prompt).toBe('1girl, current tags')
    expect(useGenerationStore.getState().request.promptParts).toEqual({
      base: '1girl, current tags',
      additional: '',
      detail: ''
    })
  })
})

describe('scene preset active persistence', () => {
  it('persists and restores the previously selected scene preset across reloads', async () => {
    const backend = installFakeBackend({
      scenePresets: [
        { id: 1, name: 'Default', sortOrder: 0, characterIds: [] },
        { id: 2, name: 'Outdoor', sortOrder: 1, characterIds: [] }
      ]
    })

    await useScenesStore.getState().loadPresets()
    expect(useScenesStore.getState().activePresetId).toBe(1)

    await useScenesStore.getState().setActivePreset(2)
    expect(backend.settings.get(ACTIVE_SCENE_PRESET_KEY)).toBe('2')

    // Reopen browser: store resets to default activePresetId: 1, then restores 2 from settings
    useScenesStore.setState({ presets: [], activePresetId: 1, scenes: [] })
    await useScenesStore.getState().loadPresets()
    expect(useScenesStore.getState().activePresetId).toBe(2)
  })
})
