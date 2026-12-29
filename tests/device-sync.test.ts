// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import type { DataScope } from '../src/shared/data-changes'
import type { CharacterCard, PromptPreset } from '../src/shared/types'
import { bindDeviceSync } from '../src/renderer/src/lib/device-sync'
import { useCharactersStore } from '../src/renderer/src/stores/characters-store'
import { DEFAULT_REQUEST, useGenerationStore } from '../src/renderer/src/stores/generation-store'
import {
  bindPromptPresetEvents,
  pickPresetParams,
  usePromptPresetsStore
} from '../src/renderer/src/stores/prompt-presets-store'
import { loadCasts, useScenesStore } from '../src/renderer/src/stores/scenes-store'

// This page follows what another device saves on the same server.

const params = pickPresetParams(DEFAULT_REQUEST)
const preset = (id: number, prompt: string): PromptPreset => ({
  id,
  name: `P${id}`,
  prompt,
  negativePrompt: '',
  params,
  promptParts: null
})
const card = (id: number, prompt: string): CharacterCard => ({
  id,
  name: `C${id}`,
  prompt,
  negativePrompt: '',
  thumbnail: '',
  enabled: true,
  center: { x: 0.5, y: 0.5 },
  folderId: null
})

let settings: Record<string, string>
let presets: PromptPreset[]
let chars: CharacterCard[]
let writes: { channel: string; request: unknown }[]
let listeners: Map<string, Set<(payload: unknown) => void>>
let unbind: (() => void)[]
let beforeAnswer: (() => void) | undefined

const emit = (channel: string, payload: unknown): void =>
  listeners.get(channel)?.forEach((listener) => listener(payload))
const changed = (scope: DataScope): void => emit('data:changed', { scope })
const saveMain = (prompt: string): void => {
  settings.main_params = JSON.stringify({ ...DEFAULT_REQUEST, prompt })
}

beforeEach(async () => {
  vi.useFakeTimers()
  settings = { prompt_preset_active: '1' }
  saveMain('one')
  presets = [preset(1, 'one'), preset(2, 'two')]
  chars = [card(1, 'girl')]
  writes = []
  listeners = new Map()
  beforeAnswer = undefined
  window.nais = {
    invoke: async (channel: string, request?: Record<string, unknown>) => {
      if (channel === 'settings:get') return { value: settings[String(request?.key)] ?? null }
      if (channel === 'promptPresets:list') return { items: structuredClone(presets) }
      if (channel === 'chars:list') {
        const answer = { folders: [], items: structuredClone(chars) }
        beforeAnswer?.()
        return answer
      }
      if (channel.endsWith(':list')) return { folders: [], items: [] }
      if (channel === 'settings:set' || channel.endsWith(':update')) {
        writes.push({ channel, request })
      }
      if (channel === 'settings:set') settings[String(request?.key)] = String(request?.value)
      if (channel === 'promptPresets:update') {
        Object.assign(presets.find((p) => p.id === request?.id) ?? {}, request?.patch)
      }
      if (channel === 'queue:status') return { items: [], running: false, delayMs: 0 }
      if (channel === 'images:list') return { items: [], total: 0, unfilteredTotal: 0 }
      if (channel === 'nai:balance') return { anlas: 0 }
      return undefined
    },
    on: (channel: string, listener: (payload: unknown) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set())
      listeners.get(channel)!.add(listener)
      return () => listeners.get(channel)!.delete(listener)
    }
  } as unknown as NaisApi
  localStorage.clear()
  useGenerationStore.setState({ request: { ...DEFAULT_REQUEST }, hydrated: false })
  usePromptPresetsStore.setState({ presets: [], loaded: false, activeId: null })
  unbind = [bindPromptPresetEvents(), bindDeviceSync()]
  await useGenerationStore.getState().hydrate()
  await usePromptPresetsStore.getState().load()
  await useCharactersStore.getState().load()
  await vi.advanceTimersByTimeAsync(1000)
  writes = []
})

afterEach(() => {
  unbind.forEach((off) => off())
  vi.useRealTimers()
  Reflect.deleteProperty(window, 'nais')
})

describe('following another device', () => {
  it('shows the prompt and preset it switched to, without saving anything back', async () => {
    presets[1].prompt = 'two, edited there'
    settings.prompt_preset_active = '2'
    saveMain('two, edited there')
    changed('prompt')
    await vi.advanceTimersByTimeAsync(3000)

    expect(usePromptPresetsStore.getState().activeId).toBe(2)
    expect(useGenerationStore.getState().request.prompt).toBe('two, edited there')
    expect(writes).toEqual([])
  })

  it('saves what is being typed here before reading', async () => {
    useGenerationStore.getState().patchRequest({ prompt: 'typed here' })
    changed('prompt')
    await vi.advanceTimersByTimeAsync(300)
    expect(useGenerationStore.getState().request.prompt).toBe('typed here')
    await vi.advanceTimersByTimeAsync(3000)
    expect(useGenerationStore.getState().request.prompt).toBe('typed here')
    expect(JSON.parse(settings.main_params).prompt).toBe('typed here')
  })

  it('reads characters again on a change and after a gap, but not while hidden', async () => {
    const prompt = (): string => useCharactersStore.getState().items[0].prompt
    chars[0].prompt = 'girl, there'
    changed('chars')
    await vi.advanceTimersByTimeAsync(1000)
    expect(prompt()).toBe('girl, there')

    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    chars[0].prompt = 'girl, later'
    changed('chars')
    await vi.advanceTimersByTimeAsync(1000)
    expect(prompt()).toBe('girl, there')
    hidden.mockRestore()

    emit('events:missed', {})
    await vi.advanceTimersByTimeAsync(1000)
    expect(prompt()).toBe('girl, later')
  })

  it('does not put an answer from before a local edit over that edit', async () => {
    beforeAnswer = () => {
      beforeAnswer = undefined
      useCharactersStore.getState().updateCard(1, { prompt: 'girl, typed' })
      chars[0].prompt = 'girl, typed'
    }
    changed('chars')
    await vi.advanceTimersByTimeAsync(260)
    expect(useCharactersStore.getState().items[0].prompt).toBe('girl, typed')
    await vi.advanceTimersByTimeAsync(2000)
    expect(useCharactersStore.getState().items[0].prompt).toBe('girl, typed')
  })

  it('keeps a cast added elsewhere when one is added here', async () => {
    const cast = (id: string): object => ({
      id,
      name: id,
      color: '#0ea5e9',
      characterIds: [],
      charRefIds: [],
      vibeIds: []
    })
    settings.scene_casts = JSON.stringify([cast('a')])
    await loadCasts()
    settings.scene_casts = JSON.stringify([cast('a'), cast('there')])
    changed('casts')
    await vi.advanceTimersByTimeAsync(1000)
    useScenesStore
      .getState()
      .addCast({ name: 'here', characterIds: [], charRefIds: [], vibeIds: [] })
    await vi.advanceTimersByTimeAsync(1000)
    const names = (JSON.parse(settings.scene_casts) as { name: string }[]).map((c) => c.name)
    expect(names).toEqual(['a', 'there', 'here'])
  })
})
