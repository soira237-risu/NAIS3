// @vitest-environment happy-dom
import { act, createElement as h, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'

const mounts = vi.hoisted(() => ({ prompt: 0 }))
vi.mock('../src/renderer/src/components/prompt-panel', () => ({
  PromptPanel: () => {
    useEffect(() => void mounts.prompt++, [])
    return h('p', { 'data-prompt': '' }, 'prompt panel')
  }
}))
vi.mock('../src/renderer/src/components/director-mode', () => ({
  DirectorMode: () => h('p', { 'data-director': '' }, 'director')
}))

import { ResultActions } from '../src/renderer/src/components/result-actions'
import { TabletShell } from '../src/renderer/src/components/tablet-shell'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import {
  COMPACT_QUERY,
  isCompactViewport,
  isTabletViewport,
  TABLET_QUERY,
  watchCompactLayout
} from '../src/renderer/src/lib/compact'
import { goBackInApp } from '../src/renderer/src/server-client/back-actions'
import { DEFAULT_REQUEST, useGenerationStore } from '../src/renderer/src/stores/generation-store'
import { useLayoutStore } from '../src/renderer/src/stores/layout-store'
import { useToastStore } from '../src/renderer/src/stores/toast-store'

let width: number
let onChange: Set<() => void>
let invoke: ReturnType<typeof vi.fn>
let host: HTMLElement
let root: Root

const LIMITS: Record<string, number> = { [COMPACT_QUERY]: 768, [TABLET_QUERY]: 1080 }

function resize(next: number): void {
  width = next
  for (const fn of [...onChange]) fn()
}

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
  mounts.prompt = 0
  useLayoutStore.setState({ mobileTab: 'prompt', centerMode: 'main', onboardingOpen: false })
  useGenerationStore.setState({
    queue: null,
    source: null,
    viewingFilePath: null,
    request: DEFAULT_REQUEST,
    batchCount: 1
  })
  useToastStore.setState({ toasts: [] })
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
const button = (text: string): HTMLButtonElement =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!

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

  it('marks the page for the CSS and follows the width', () => {
    const stop = watchCompactLayout()
    const marked = (): boolean => document.documentElement.hasAttribute('data-compact')
    expect(marked()).toBe(true)
    resize(1200)
    expect(marked()).toBe(false)
    resize(390)
    expect(marked()).toBe(true)
    stop()
    resize(1200)
    expect(marked()).toBe(true)
  })
})

describe('tablet shell', () => {
  it('keeps the prompt panel next to the tabs, whichever tab is open', async () => {
    await render(h(TabletShell))
    expect(tabs()).toHaveLength(3)
    // The phone's prompt tab has no counterpart here
    expect(selected()).toBe('결과')
    const visible = (): boolean => !host.querySelector('[data-prompt]')!.closest('.hidden,[hidden]')
    for (const tab of tabs()) {
      await act(async () => tab.click())
      expect(tab.getAttribute('aria-selected')).toBe('true')
      expect(visible()).toBe(true)
    }
    expect(mounts.prompt).toBe(1)
  })

  it('gives the director the whole width without losing the prompt panel', async () => {
    await render(h(TabletShell))
    await act(async () => useLayoutStore.getState().setCenterMode('director'))
    expect(host.querySelector('[data-director]')).not.toBeNull()
    expect(host.querySelector('[data-prompt]')!.closest('.hidden')).not.toBeNull()
    await act(async () => useLayoutStore.getState().setCenterMode('main'))
    expect(host.querySelector('[data-prompt]')!.closest('.hidden')).toBeNull()
    expect(mounts.prompt).toBe(1)
  })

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

describe('result actions', () => {
  it('saves the shown image', async () => {
    invoke.mockImplementation(async () => ({ saved: true }))
    await render(h(ResultActions))
    expect(button('이미지 저장').disabled).toBe(true)
    await act(async () => useGenerationStore.setState({ viewingFilePath: '/a.png' }))
    await act(async () => button('이미지 저장').click())
    expect(invoke).toHaveBeenCalledWith('images:saveAs', { filePath: '/a.png' })
    expect(useToastStore.getState().toasts.map((toast) => toast.type)).toEqual(['success'])
  })

  it('generates with the current settings and count, and cancels while running', async () => {
    useGenerationStore.setState({ viewingFilePath: '/a.png', batchCount: 3 })
    await render(h(ResultActions))
    expect(button('다시 생성').textContent).toContain('3')
    await act(async () => button('다시 생성').click())
    expect(invoke).toHaveBeenCalledWith('queue:enqueue', expect.objectContaining({ count: 3 }))

    await act(async () =>
      useGenerationStore.setState({
        queue: {
          items: [
            { id: 'a', state: 'generating', request: DEFAULT_REQUEST },
            { id: 'b', state: 'pending', request: DEFAULT_REQUEST }
          ],
          running: true,
          delayMs: 0
        }
      })
    )
    await act(async () => button('취소').click())
    expect(invoke).toHaveBeenCalledWith('queue:cancel', { ids: ['a', 'b'] })
  })

  it('keeps the shown image and says why when the server cannot be reached', async () => {
    useGenerationStore.setState({ viewingFilePath: '/a.png' })
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'queue:enqueue' || channel === 'settings:set') throw new Error('no server')
      return undefined
    })
    await render(h(ResultActions))
    await act(async () => button('다시 생성').click())
    expect(useGenerationStore.getState().viewingFilePath).toBe('/a.png')
    expect(useToastStore.getState().toasts.map((toast) => toast.message)).toEqual(['no server'])
  })
})
