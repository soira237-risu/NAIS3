// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerationRequest, QueueStatus } from '@shared/types'
import type { NaisApi } from '../src/preload/index'
import { SceneGenerateBar } from '../src/renderer/src/components/scene-generate-bar'
import { SceneMode } from '../src/renderer/src/components/scene-mode'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import { COMPACT_QUERY } from '../src/renderer/src/lib/compact'
import { DEFAULT_REQUEST, useGenerationStore } from '../src/renderer/src/stores/generation-store'
import { useScenesStore } from '../src/renderer/src/stores/scenes-store'

let root: Root
let container: HTMLDivElement

function stubWidth(compact: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === COMPACT_QUERY ? compact : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {}
  }))
}

const pending = (n: number): QueueStatus => ({
  items: Array.from({ length: n }, (_, i) => ({
    id: `q${i}`,
    state: i === 0 ? 'generating' : 'pending',
    request: DEFAULT_REQUEST as GenerationRequest
  })),
  running: true,
  delayMs: 0
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.nais = {
    invoke: vi.fn(async () => []),
    on: () => () => {}
  } as unknown as NaisApi
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const button = (): HTMLButtonElement => container.querySelector('button')!

describe('phone scene generate bar', () => {
  it('is disabled until something is queued, then generates every queued scene', async () => {
    const generateReserved = vi.fn(async () => {})
    useScenesStore.setState({ reservedTotal: 0, generateReserved })
    useGenerationStore.setState({ queue: null })
    await act(async () => root.render(h(SceneGenerateBar)))
    expect(button().disabled).toBe(true)

    await act(async () => useScenesStore.setState({ reservedTotal: 3 }))
    expect(button().disabled).toBe(false)
    expect(button().textContent).toContain('3')
    await act(async () => button().click())
    expect(generateReserved).toHaveBeenCalledTimes(1)
  })

  it('turns into a cancel button while the queue runs', async () => {
    const cancelAll = vi.fn(async () => {})
    useScenesStore.setState({ reservedTotal: 0, generateReserved: vi.fn() })
    useGenerationStore.setState({ queue: pending(4), cancelAll })
    await act(async () => root.render(h(SceneGenerateBar)))
    // The queue line comes first; the bar itself is still one big cancel button
    const buttons = [...container.querySelectorAll('button')]
    expect(buttons[0].textContent).toContain('대기 3')
    const cancel = buttons.at(-1)!
    expect(cancel.disabled).toBe(false)
    expect(cancel.textContent).toContain('(4)')
    await act(async () => cancel.click())
    expect(cancelAll).toHaveBeenCalledTimes(1)
  })
})

describe('scene grid columns', () => {
  async function renderGrid(compact: boolean): Promise<string> {
    stubWidth(compact)
    useScenesStore.setState({
      scenes: [],
      selectedId: null,
      columns: 4,
      loadPresets: vi.fn(async () => {})
    })
    await act(async () => root.render(h(TooltipProvider, null, h(SceneMode))))
    return container.querySelector<HTMLElement>('.grid.gap-3')!.style.gridTemplateColumns
  }

  it('keeps the saved column count on wide screens', async () => {
    expect(await renderGrid(false)).toBe('repeat(4, minmax(0, 1fr))')
  })

  it('shows two columns on phones without changing the saved setting', async () => {
    expect(await renderGrid(true)).toBe('repeat(2, minmax(0, 1fr))')
    expect(useScenesStore.getState().columns).toBe(4)
  })
})
