// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import { InpaintHost } from '../src/renderer/src/components/inpaint-host'
import { ModeScreen } from '../src/renderer/src/components/mobile-shell'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import { COMPACT_QUERY } from '../src/renderer/src/lib/compact'
import { useGenerationStore } from '../src/renderer/src/stores/generation-store'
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
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const render = (mode: Parameters<typeof ModeScreen>[0]['mode']): Promise<void> =>
  act(async () => root.render(h(TooltipProvider, null, h(ModeScreen, { mode }))))

describe('screens opened from More on a phone', () => {
  it('shows only the wide-screen notice for the director', async () => {
    stubWidth(true)
    await render('director')
    const notes = container.querySelectorAll('[role=note]')
    expect(notes).toHaveLength(1)
    // 뒤로 가기 하나뿐 — 디렉터 화면(캔버스·툴바)은 그리지 않는다
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(container.querySelector('canvas')).toBeNull()
  })

  it('draws phone-ready screens without the notice', async () => {
    stubWidth(true)
    useScenesStore.setState({ scenes: [], selectedId: null, loadPresets: vi.fn(async () => {}) })
    await render('scene')
    expect(container.querySelector('[role=note]')).toBeNull()
    expect(container.querySelector('.grid.gap-3')).not.toBeNull()
  })
})

describe('inpaint mask editing', () => {
  const target = { base64: 'AAAA', width: 832, height: 1216 }

  it('shows the wide-screen notice instead of the mask editor on a phone; closing cancels', async () => {
    stubWidth(true)
    useGenerationStore.setState({ inpaintTarget: target })
    await act(async () => root.render(h(InpaintHost)))
    const dialog = document.querySelector('[role=dialog]')!
    expect(dialog).not.toBeNull()
    expect(document.querySelector('canvas')).toBeNull()
    const close = [...dialog.querySelectorAll('button')].find((b) => !b.getAttribute('aria-label'))!
    await act(async () => close.click())
    expect(useGenerationStore.getState().inpaintTarget).toBeNull()
  })

  it('still opens nothing when there is no inpaint target', async () => {
    stubWidth(true)
    useGenerationStore.setState({ inpaintTarget: null })
    await act(async () => root.render(h(InpaintHost)))
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
})
