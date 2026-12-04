// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import { ImageContextMenu } from '../src/renderer/src/components/image-context-menu'
import { PageNav } from '../src/renderer/src/components/page-nav'
import { hasDesktopShell, isServerRuntime, isWebRuntime } from '../src/renderer/src/lib/compact'
import { useLanguageStore } from '../src/renderer/src/lib/i18n'
import { useLayoutStore } from '../src/renderer/src/stores/layout-store'

// Desktop-only UI (file explorer, web tab) is shown in the Electron app exactly as before and
// left out of the browser and server runtimes, where the main process has no window to open.

type Runtime = 'electron' | 'browser' | 'server'

function install(runtime: Runtime): void {
  const api = {
    invoke: vi.fn(async (channel: string) =>
      channel === 'images:readMetadata' ? { error: 'no metadata' } : { value: null }
    ),
    on: () => () => {}
  } as unknown as NaisApi
  if (runtime !== 'electron') (api as { runtime?: string }).runtime = runtime
  window.nais = api
}

let root: Root | null = null
let host: HTMLElement | null = null

async function render(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root!.render(element))
  return host
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  )
  useLanguageStore.setState({ lang: 'en' })
  useLayoutStore.setState({ hiddenPages: [], centerMode: 'main' })
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  host?.remove()
  host = null
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('runtime predicates', () => {
  it('tells Electron (no runtime) from the browser and server runtimes', () => {
    install('electron')
    expect([isWebRuntime(), hasDesktopShell(), isServerRuntime()]).toEqual([false, true, false])
    install('browser')
    expect([isWebRuntime(), hasDesktopShell(), isServerRuntime()]).toEqual([true, false, false])
    install('server')
    expect([isWebRuntime(), hasDesktopShell(), isServerRuntime()]).toEqual([true, false, true])
  })
})

describe('page navigation', () => {
  const tabs = (container: HTMLElement): string[] =>
    [...container.querySelectorAll('button')].map((button) => button.textContent ?? '')

  it('keeps the web tab in Electron', async () => {
    install('electron')
    const container = await render(h(PageNav))
    expect(tabs(container)).toEqual(['Main', 'Scene', 'Director', 'Library', 'Web'])
  })

  it.each(['browser', 'server'] as const)(
    'leaves the web tab out in the %s runtime',
    async (runtime) => {
      install(runtime)
      const container = await render(h(PageNav))
      expect(tabs(container)).toEqual(['Main', 'Scene', 'Director', 'Library'])
    }
  )
})

describe('image context menu', () => {
  async function openMenu(): Promise<string[]> {
    const container = await render(
      h(ImageContextMenu, { filePath: 'C:/out/a.png' }, h('div', { id: 'target' }, 'image'))
    )
    const target = container.querySelector('#target')!
    await act(async () => {
      target.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, button: 2, clientX: 5, clientY: 5 })
      )
    })
    return [...document.querySelectorAll('[role="menuitem"]')].map((item) =>
      (item.textContent ?? '').trim()
    )
  }

  it('offers "Show in file explorer" in Electron', async () => {
    install('electron')
    const items = await openMenu()
    expect(items).toContain('Copy image')
    expect(items).toContain('Show in file explorer')
  })

  it('leaves "Show in file explorer" out on the server but keeps copying', async () => {
    install('server')
    const items = await openMenu()
    expect(items).toContain('Copy image')
    expect(items).not.toContain('Show in file explorer')
  })
})
