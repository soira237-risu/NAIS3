// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import { DirectorMode } from '../src/renderer/src/components/director-mode'
import { MosaicEditorPage } from '../src/renderer/src/components/mosaic-editor'
import { SidePageHost } from '../src/renderer/src/components/side-page-host'
import { useLanguageStore } from '../src/renderer/src/lib/i18n'
import { useDirectorStore } from '../src/renderer/src/stores/director-store'
import { useSidePageStore } from '../src/renderer/src/stores/side-page-store'
import './happy-dom-animations'

let root: Root
let container: HTMLDivElement
let invoke: ReturnType<typeof vi.fn>
let run: ReturnType<typeof vi.fn>

const initialDirectorState = useDirectorStore.getState()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  invoke = vi.fn().mockResolvedValue({ value: null })
  window.nais = { invoke, on: () => () => {} } as unknown as NaisApi
  run = vi.fn().mockResolvedValue(undefined)
  useLanguageStore.setState({ lang: 'ko' })
  useDirectorStore.setState({
    ...initialDirectorState,
    stack: ['AAAA'],
    loading: false,
    instantRun: false,
    run
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  useDirectorStore.setState(initialDirectorState, true)
  useSidePageStore.setState({ page: null, closeHandler: null })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.trim().startsWith(text)
  )
  if (!found) throw new Error(`button not found: ${text}`)
  return found
}

const click = (el: HTMLElement): Promise<void> => act(async () => el.click())

describe('director local editor pages', () => {
  const renderWithHost = (): Promise<void> =>
    act(async () => root.render(h(SidePageHost, null, h(DirectorMode))))

  it('does not open an editor after leaving the director while measuring the image', async () => {
    // 이미지 크기 해독을 손으로 끝낸다 — 그사이 디렉터를 떠나는 상황을 재현
    const pending: { onload: (() => void) | null }[] = []
    vi.stubGlobal(
      'Image',
      class {
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        naturalWidth = 8
        naturalHeight = 8
        set src(_: string) {
          pending.push(this)
        }
      }
    )
    const finishDecodes = (): Promise<void> =>
      act(async () => pending.splice(0).forEach((img) => img.onload?.()))

    await renderWithHost()
    await click(button('모자이크'))
    await click(button('편집기 열기'))
    await act(async () => root.render(h(SidePageHost, null, h('div'))))
    await finishDecodes()
    expect(useSidePageStore.getState().page).toBeNull()

    // 머물러 있으면 해독이 끝난 뒤 그대로 열린다
    await renderWithHost()
    await click(button('모자이크'))
    await click(button('편집기 열기'))
    await finishDecodes()
    expect(useSidePageStore.getState().page?.id).toBe('director:mosaic')
  })

  it('keeps the close handler of a mosaic page that replaced one still turning away', async () => {
    const cancelOld = vi.fn()
    const cancelNew = vi.fn()
    const page = (key: string, onCancel: () => void): ReturnType<typeof h> =>
      h(MosaicEditorPage, {
        key,
        ready: false,
        imageBase64: 'AAAA',
        width: 8,
        height: 8,
        onConfirm: vi.fn(),
        onCancel
      })
    // 새 페이지가 올라온 뒤에 옛 페이지가 내려간다 (페이지 넘김 애니메이션)
    await act(async () => root.render(h('div', null, page('old', cancelOld))))
    await act(async () =>
      root.render(h('div', null, page('old', cancelOld), page('new', cancelNew)))
    )
    await act(async () => root.render(h('div', null, page('new', cancelNew))))

    // 마우스 뒤로가기가 여전히 새 페이지의 미저장 확인을 거친다 (편집이 없으니 바로 닫힘)
    useSidePageStore.getState().closeHandler?.()
    expect(cancelNew).toHaveBeenCalledOnce()
    expect(cancelOld).not.toHaveBeenCalled()

    await act(async () => root.render(h('div')))
    expect(useSidePageStore.getState().closeHandler).toBeNull()
  })
})
