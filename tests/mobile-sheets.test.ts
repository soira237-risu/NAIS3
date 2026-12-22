// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement as h, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogTitle } from '../src/renderer/src/components/ui/dialog'
import { COMPACT_QUERY } from '../src/renderer/src/lib/compact'
import { t } from '../src/renderer/src/lib/i18n'
import {
  keepFocusedFieldVisible,
  useCompactSheetFocus
} from '../src/renderer/src/lib/compact-sheet'

let root: Root
let container: HTMLDivElement

/** 폰 폭(compact) 여부를 정해 matchMedia를 흉내 낸다 */
function stubWidth(compact: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === COMPACT_QUERY ? compact : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {}
  }))
}

function stubVisualViewport(height: number): EventTarget & { height: number; scale: number } {
  const vv = Object.assign(new EventTarget(), { height, scale: 1, offsetLeft: 0, offsetTop: 0 })
  vi.stubGlobal('visualViewport', vv)
  return vv
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderDialog(compactSheet: boolean): Promise<void> {
  return act(async () =>
    root.render(
      h(
        Dialog,
        { open: true },
        h(
          DialogContent,
          { compactSheet, className: 'max-w-[420px] p-5', 'aria-describedby': undefined },
          h(DialogTitle, null, 'title'),
          h('input', { 'aria-label': 'field' })
        )
      )
    )
  )
}

const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[role=dialog]')!
const closeButton = (): HTMLElement =>
  document.querySelector<HTMLElement>(`[role=dialog] button[aria-label="${t('ui.close')}"]`)!

describe('dialog as a full-screen sheet on phone widths', () => {
  it('leaves the wide-screen dialog untouched (same classes, no sheet marker)', async () => {
    stubWidth(false)
    await renderDialog(false)
    const plain = { content: dialog().className, close: closeButton().className }
    await act(async () => root.unmount())
    root = createRoot(container)
    await renderDialog(true)
    expect(dialog().className).toBe(plain.content)
    expect(closeButton().className).toBe(plain.close)
    expect(dialog().hasAttribute('data-compact-sheet')).toBe(false)
    expect(dialog().style.height).toBe('')
  })

  it('fills the screen and pins a finger-sized close button on phone widths', async () => {
    stubWidth(true)
    stubVisualViewport(844)
    await renderDialog(true)
    const cls = dialog().className.split(/\s+/)
    expect(dialog().hasAttribute('data-compact-sheet')).toBe(true)
    // 가운데 정렬 translate를 없애야 닫기 버튼의 fixed가 화면 기준이 된다
    for (const c of [
      'max-md:translate-none',
      'max-md:left-0',
      'max-md:top-0',
      'max-md:w-full',
      'max-md:max-w-none',
      'max-md:max-h-none',
      'max-md:overflow-y-auto'
    ])
      expect(cls).toContain(c)
    const close = closeButton().className.split(/\s+/)
    expect(close).toContain('max-md:fixed')
    expect(close).toContain('max-md:size-10')
  })

  it('does not turn small dialogs into sheets', async () => {
    stubWidth(true)
    await renderDialog(false)
    expect(dialog().hasAttribute('data-compact-sheet')).toBe(false)
  })

  it('follows the visible height so a soft keyboard does not hide the inputs', async () => {
    stubWidth(true)
    const vv = stubVisualViewport(844)
    await renderDialog(true)
    expect(dialog().style.height).toBe('844px')
    await act(async () => {
      vv.height = 420
      vv.dispatchEvent(new Event('resize'))
    })
    expect(dialog().style.height).toBe('420px')
  })
})

function SheetHarness({ compact }: { compact: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useCompactSheetFocus(open, compact, ref)
  return h(
    'div',
    null,
    h('button', { id: 'opener', onClick: () => setOpen(true) }, 'open'),
    open &&
      h(
        'div',
        // eslint-disable-next-line react-hooks/refs
        { ref, id: 'sheet' },
        h('button', { id: 'close', onClick: () => setOpen(false) }, 'close'),
        h('textarea', { id: 'field' })
      )
  )
}

async function frame(): Promise<void> {
  await act(async () => {
    await new Promise((r) => requestAnimationFrame(() => r(null)))
  })
}

describe('overlay sheet focus', () => {
  it('moves focus into the sheet (not to a text field) and back to the opener', async () => {
    await act(async () => root.render(h(SheetHarness, { compact: true })))
    const opener = document.getElementById('opener')!
    opener.focus()
    await act(async () => opener.click())
    await frame()
    expect(document.activeElement?.id).toBe('close')
    await act(async () => document.getElementById('close')!.click())
    expect(document.activeElement).toBe(opener)
  })

  it('leaves focus alone on wide screens', async () => {
    await act(async () => root.render(h(SheetHarness, { compact: false })))
    const opener = document.getElementById('opener')!
    opener.focus()
    await act(async () => opener.click())
    await frame()
    expect(document.activeElement).toBe(opener)
  })
})

describe('soft keyboard', () => {
  it('scrolls the focused field back into view when the visible area shrinks', async () => {
    const vv = stubVisualViewport(844)
    const field = document.createElement('textarea')
    document.body.append(field)
    field.focus()
    const scroll = vi.fn()
    field.scrollIntoView = scroll
    const off = keepFocusedFieldVisible()
    vv.dispatchEvent(new Event('resize'))
    await new Promise((r) => requestAnimationFrame(() => r(null)))
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    off()
    scroll.mockClear()
    vv.dispatchEvent(new Event('resize'))
    await new Promise((r) => requestAnimationFrame(() => r(null)))
    expect(scroll).not.toHaveBeenCalled()
  })

  it('ignores resizes while a button has focus', async () => {
    const vv = stubVisualViewport(844)
    const button = document.createElement('button')
    document.body.append(button)
    button.focus()
    const scroll = vi.fn()
    button.scrollIntoView = scroll
    const off = keepFocusedFieldVisible()
    vv.dispatchEvent(new Event('resize'))
    await new Promise((r) => requestAnimationFrame(() => r(null)))
    expect(scroll).not.toHaveBeenCalled()
    off()
  })
})

describe('phone-width hit areas', () => {
  const css = readFileSync('src/renderer/src/assets/main.css', 'utf8')
  const block = css.slice(css.indexOf(':where(html[data-compact])'))
  const afterRule = block.slice(0, block.indexOf('::after {'))

  it('does not lay the invisible hit area over containers of other controls', () => {
    // dnd-kit 정렬 항목은 role=button 감싸개라, ::after가 그 위를 덮으면 안쪽 버튼이 눌리지 않았다
    const notHas = afterRule.slice(afterRule.lastIndexOf(':not('))
    expect(notHas).toContain(':has(')
    for (const inner of ['button', "[role='button']", 'input', 'textarea', "[role='switch']"])
      expect(notHas).toContain(inner)
  })
})
