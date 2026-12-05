// @vitest-environment happy-dom
import { act, createElement as h, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasActiveSearchFilter } from '@shared/search-query'
import type { NaisApi } from '../src/preload/index'
import { Lightbox } from '../src/renderer/src/components/lightbox'
import { Dialog, DialogContent, DialogTitle } from '../src/renderer/src/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '../src/renderer/src/components/ui/popover'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import { COMPACT_QUERY } from '../src/renderer/src/lib/compact'
import { goBackInApp } from '../src/renderer/src/server-client/back-actions'
import { useCharactersStore } from '../src/renderer/src/stores/characters-store'
import { useFragmentsStore } from '../src/renderer/src/stores/fragments-store'
import { useLayoutStore } from '../src/renderer/src/stores/layout-store'
import { useLibraryStore } from '../src/renderer/src/stores/library-store'
import { useCharRefsStore, useVibesStore } from '../src/renderer/src/stores/refs-store'
import { useScenesStore } from '../src/renderer/src/stores/scenes-store'
import { useSidePageStore } from '../src/renderer/src/stores/side-page-store'

// What one press of the browser's back button undoes in the app, innermost first, and where
// it stops (so that the next press may leave the app).

let root: Root | null = null
let host: HTMLElement | null = null

function stubWidth(compact: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === COMPACT_QUERY ? compact : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {}
  }))
}

async function render(element: React.ReactElement): Promise<void> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root!.render(element))
}

/** One back press, with React settled afterwards */
async function back(): Promise<boolean> {
  let handled = false
  await act(async () => {
    handled = goBackInApp()
  })
  return handled
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  stubWidth(true)
  window.nais = {
    runtime: 'server',
    invoke: vi.fn(async () => ({ items: [], stacks: [], total: 0, unfilteredTotal: 0 })),
    on: () => () => {}
  } as unknown as NaisApi
  useLayoutStore.setState({
    centerMode: 'main',
    mobileTab: 'prompt',
    leftOpen: true,
    onboardingOpen: false,
    hiddenPages: []
  })
  useSidePageStore.setState({ page: null })
  useScenesStore.setState({ selectedId: null, editMode: false })
  useLibraryStore.setState({ currentStack: null, filter: {}, editMode: false })
  for (const store of [useCharactersStore, useFragmentsStore, useVibesStore, useCharRefsStore]) {
    store.getState().setOverlayOpen(false)
  }
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  host?.remove()
  host = null
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('back at the starting point', () => {
  it('has nothing to go back from on the prompt tab', async () => {
    expect(await back()).toBe(false)
    expect(useLayoutStore.getState().mobileTab).toBe('prompt')
  })

  it('has nothing to go back from on the main page of a wide screen', async () => {
    stubWidth(false)
    expect(await back()).toBe(false)
  })

  it('leaves onboarding and the restart overlay alone', async () => {
    useLayoutStore.setState({ onboardingOpen: true, mobileTab: 'history' })
    expect(await back()).toBe(false)
    expect(useLayoutStore.getState().mobileTab).toBe('history')

    useLayoutStore.setState({ onboardingOpen: false })
    const overlay = document.createElement('p')
    overlay.id = 'nais-restart-title'
    document.body.appendChild(overlay)
    expect(await back()).toBe(false)
    expect(useLayoutStore.getState().mobileTab).toBe('history')
  })
})

describe('back closes what is open on top', () => {
  it('closes a dialog and keeps the screen underneath', async () => {
    const onOpenChange = vi.fn()
    function Host(): React.JSX.Element {
      const [open, setOpen] = useState(true)
      return h(
        Dialog,
        {
          open,
          onOpenChange: (next: boolean) => {
            onOpenChange(next)
            setOpen(next)
          }
        },
        h(DialogContent, { 'aria-describedby': undefined }, h(DialogTitle, null, 'Settings'))
      )
    }
    useLayoutStore.setState({ mobileTab: 'more', centerMode: 'scene' })
    await render(h(Host))
    expect(document.querySelector('[role="dialog"][data-state="open"]')).not.toBeNull()

    expect(await back()).toBe(true)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(document.querySelector('[role="dialog"][data-state="open"]')).toBeNull()
    expect(useLayoutStore.getState().centerMode).toBe('scene')
    expect(useLayoutStore.getState().mobileTab).toBe('more')
  })

  it('closes a popover before the dialog it belongs to', async () => {
    function Host(): React.JSX.Element {
      const [open, setOpen] = useState(true)
      return h(
        Dialog,
        { open, onOpenChange: setOpen },
        h(
          DialogContent,
          { 'aria-describedby': undefined },
          h(DialogTitle, null, 'Parameters'),
          h(
            Popover,
            { defaultOpen: true },
            h(PopoverTrigger, null, 'Sampler'),
            h(PopoverContent, null, h('button', { id: 'option' }, 'Euler'))
          )
        )
      )
    }
    await render(h(Host))
    expect(document.querySelector('#option')).not.toBeNull()

    expect(await back()).toBe(true)
    expect(document.querySelector('#option')).toBeNull()
    expect(document.querySelector('[role="dialog"][data-state="open"]')).not.toBeNull()

    expect(await back()).toBe(true)
    expect(document.querySelector('[role="dialog"][data-state="open"]')).toBeNull()
  })

  it('closes the image viewer', async () => {
    const onClose = vi.fn()
    useLayoutStore.setState({ mobileTab: 'history' })
    await render(
      h(
        TooltipProvider,
        null,
        h(Lightbox, { filePaths: ['a.png', 'b.png'], index: 1, onIndex: () => {}, onClose })
      )
    )
    expect(await back()).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useLayoutStore.getState().mobileTab).toBe('history')
  })

  it('closes a side page', async () => {
    useLayoutStore.setState({ mobileTab: 'more', centerMode: 'director' })
    useSidePageStore.getState().open({ id: 'director:mosaic', render: () => null })
    expect(await back()).toBe(true)
    expect(useSidePageStore.getState().page).toBeNull()
    expect(useLayoutStore.getState().centerMode).toBe('director')
  })

  it.each([
    ['characters', useCharactersStore],
    ['fragments', useFragmentsStore],
    ['vibes', useVibesStore],
    ['character references', useCharRefsStore]
  ] as const)('closes the %s list of the prompt panel', async (_name, store) => {
    store.getState().setOverlayOpen(true)
    expect(await back()).toBe(true)
    expect(store.getState().overlayOpen).toBe(false)
    expect(await back()).toBe(false)
  })

  it('goes to the prompt tab first when the open list is on another tab', async () => {
    useFragmentsStore.getState().setOverlayOpen(true)
    useLayoutStore.setState({ mobileTab: 'history' })
    expect(await back()).toBe(true)
    expect(useLayoutStore.getState().mobileTab).toBe('prompt')
    expect(useFragmentsStore.getState().overlayOpen).toBe(true)

    expect(await back()).toBe(true)
    expect(useFragmentsStore.getState().overlayOpen).toBe(false)
  })
})

describe('back walks up to the prompt tab', () => {
  it('goes from a scene to the scene list, the menu, the prompt tab, then stops', async () => {
    useLayoutStore.setState({ mobileTab: 'more', centerMode: 'scene' })
    useScenesStore.setState({ selectedId: 7 })

    expect(await back()).toBe(true)
    expect(useScenesStore.getState().selectedId).toBeNull()
    expect(useLayoutStore.getState().centerMode).toBe('scene')

    expect(await back()).toBe(true)
    expect(useLayoutStore.getState().centerMode).toBe('main')
    expect(useLayoutStore.getState().mobileTab).toBe('more')

    expect(await back()).toBe(true)
    expect(useLayoutStore.getState().mobileTab).toBe('prompt')

    expect(await back()).toBe(false)
  })

  it('ends scene selection before leaving the scene list', async () => {
    useLayoutStore.setState({ mobileTab: 'more', centerMode: 'scene' })
    useScenesStore.setState({ editMode: true })
    expect(await back()).toBe(true)
    expect(useScenesStore.getState().editMode).toBe(false)
    expect(useLayoutStore.getState().centerMode).toBe('scene')
  })

  it('clears the library search, leaves the stack, then leaves the library', async () => {
    useLayoutStore.setState({ mobileTab: 'more', centerMode: 'library' })
    useLibraryStore.setState({
      currentStack: { id: 3, name: 'Stack' } as never,
      filter: { artists: ['someone'] }
    })

    expect(hasActiveSearchFilter(useLibraryStore.getState().filter)).toBe(true)

    expect(await back()).toBe(true)
    expect(useLibraryStore.getState().filter).toEqual({})
    expect(useLibraryStore.getState().currentStack).not.toBeNull()

    expect(await back()).toBe(true)
    expect(useLibraryStore.getState().currentStack).toBeNull()
    expect(useLayoutStore.getState().centerMode).toBe('library')

    expect(await back()).toBe(true)
    expect(useLayoutStore.getState().centerMode).toBe('main')
  })

  it('returns from the result and history tabs to the prompt tab', async () => {
    for (const tab of ['result', 'history', 'more'] as const) {
      useLayoutStore.setState({ mobileTab: tab })
      expect(await back()).toBe(true)
      expect(useLayoutStore.getState().mobileTab).toBe('prompt')
    }
  })

  it('does not touch a scene that is open behind another tab', async () => {
    useLayoutStore.setState({ mobileTab: 'history', centerMode: 'scene' })
    useScenesStore.setState({ selectedId: 7 })
    expect(await back()).toBe(true)
    expect(useLayoutStore.getState().mobileTab).toBe('prompt')
    expect(useScenesStore.getState().selectedId).toBe(7)
    expect(useLayoutStore.getState().centerMode).toBe('scene')
    expect(await back()).toBe(false)
  })

  it('goes from a scene back to the main page on a wide screen', async () => {
    stubWidth(false)
    useLayoutStore.setState({ centerMode: 'scene', mobileTab: 'prompt' })
    useScenesStore.setState({ selectedId: 7 })
    expect(await back()).toBe(true)
    expect(useScenesStore.getState().selectedId).toBeNull()
    expect(await back()).toBe(true)
    expect(useLayoutStore.getState().centerMode).toBe('main')
    expect(await back()).toBe(false)
  })
})
