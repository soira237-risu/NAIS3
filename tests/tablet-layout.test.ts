// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'

vi.mock('../src/renderer/src/components/prompt-panel', () => ({
  PromptPanel: () => h('p', { 'data-prompt': '' }, 'prompt panel')
}))
vi.mock('../src/renderer/src/components/director-mode', () => ({
  DirectorMode: () => h('p', { 'data-director': '' }, 'director')
}))

import { TabletShell } from '../src/renderer/src/components/tablet-shell'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import {
  COMPACT_QUERY,
  isCompactViewport,
  isTabletViewport,
  TABLET_QUERY
} from '../src/renderer/src/lib/compact'
import { goBackInApp } from '../src/renderer/src/server-client/back-actions'
import { DEFAULT_REQUEST, useGenerationStore } from '../src/renderer/src/stores/generation-store'
import { useLayoutStore } from '../src/renderer/src/stores/layout-store'

let width: number
let onChange: Set<() => void>
let invoke: ReturnType<typeof vi.fn>
let host: HTMLElement
let root: Root

const LIMITS: Record<string, number> = { [COMPACT_QUERY]: 768, [TABLET_QUERY]: 1080 }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onChange = new Set()
  width = 820
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return width < (LIMITS[query] ?? 0)
    },
    addEventListener: (_: string, fn: () => void) => onChange.add(fn),
    removeEventListener: (_: string, fn: () => void) => onChange.delete(fn)
  }))
  invoke = vi.fn(async (channel: string) =>
    channel === 'images:list' ? { items: [], total: 0, unfilteredTotal: 0 } : undefined
  )
  window.nais = { runtime: 'server', invoke, on: () => () => {} } as unknown as NaisApi
  useLayoutStore.setState({ mobileTab: 'prompt', centerMode: 'main', onboardingOpen: false })
  useGenerationStore.setState({
    queue: null,
    source: null,
    viewingFilePath: null,
    request: DEFAULT_REQUEST,
    batchCount: 1
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.documentElement.removeAttribute('data-compact')
  vi.unstubAllGlobals()
})

const render = (node: React.ReactNode): Promise<void> =>
  act(async () => root.render(h(TooltipProvider, null, node)))
const selected = (): string | null | undefined =>
  host.querySelector('[role=tab][aria-selected=true]')?.textContent
const tabs = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[role=tab]')]

describe('which layout a width gets', () => {
  it('tablets are compact, but only on the web', () => {
    expect([isCompactViewport(), isTabletViewport()]).toEqual([true, true])
    width = 1080
    expect([isCompactViewport(), isTabletViewport()]).toEqual([false, false])
    width = 767
    expect([isCompactViewport(), isTabletViewport()]).toEqual([true, false])

    // Electron at 125% zoom: the title bar with the window buttons has to stay
    window.nais = { invoke, on: () => () => {} } as unknown as NaisApi
    width = 864
    expect([isCompactViewport(), isTabletViewport()]).toEqual([false, false])
  })
})

describe('tablet shell', () => {
  it('shows the result when a generation is started here, not when another device starts one', async () => {
    await render(h(TabletShell))
    await act(async () => tabs()[1].click())
    await act(async () =>
      useGenerationStore.setState({
        queue: {
          items: [{ id: 'other', state: 'pending', request: DEFAULT_REQUEST }],
          running: true,
          delayMs: 0
        }
      })
    )
    expect(selected()).toBe('히스토리')
    await act(async () => useGenerationStore.getState().generate())
    expect(selected()).toBe('결과')
  })

  it('back goes to the result tab first, then out', () => {
    useLayoutStore.setState({ mobileTab: 'history' })
    expect(goBackInApp()).toBe(true)
    expect(useLayoutStore.getState().mobileTab).toBe('result')
    expect(goBackInApp()).toBe(false)
  })
})
