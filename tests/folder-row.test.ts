// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FOLDER_COLORS, type ListFolder } from '@shared/types'
import type { NaisApi } from '../src/preload/index'
import { FolderListView } from '../src/renderer/src/components/folder-list-view'
import { buildDisplayRows } from '../src/renderer/src/lib/folder-list'

const NAME = 'Game/원신/DNF/니케/OVERWATCH'
const folder = { id: 7, name: NAME, sortOrder: 0, collapsed: true, color: null } as ListFolder
const items = [
  { id: 1, folderId: 7 },
  { id: 2, folderId: 7 }
]

let root: Root
let container: HTMLDivElement
const actions = {
  rename: vi.fn(),
  toggleCollapse: vi.fn(),
  setColor: vi.fn(),
  remove: vi.fn(),
  addItem: vi.fn()
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.nais = { invoke: vi.fn(async () => []), on: () => () => {} } as unknown as NaisApi
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      h(FolderListView, {
        rows: buildDisplayRows([folder], items),
        searching: false,
        expandedId: null,
        folderActions: actions,
        onMove: () => {},
        renderHeader: () => null,
        emptyText: 'empty'
      })
    )
  )
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const named = (scope: ParentNode, label: string): HTMLButtonElement[] =>
  [...scope.querySelectorAll('button')].filter(
    (b) => b.getAttribute('aria-label') === label || b.textContent === label
  )
const menu = (): HTMLElement | null => document.querySelector('[role="dialog"]')
const click = (el: HTMLElement): Promise<void> => act(async () => el.click())

async function openMenu(): Promise<HTMLElement> {
  await click(named(container, `"${NAME}" 메뉴`)[0])
  return menu()!
}

/** 팝오버가 닫히며 포커스를 되돌리는 타이머까지 지나간다 */
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 30))
  })

describe('folder row', () => {
  it('keeps the count outside the text that may be cut and gives the whole name', () => {
    const name = container.querySelector(`[title="${NAME}"]`)!
    expect(name.textContent).toBe(NAME)
    expect(name.nextElementSibling?.textContent).toBe('2')
  })

  it('breaks a long name after a slash', () => {
    const name = container.querySelector(`[title="${NAME}"]`)!
    const breaks = [...name.querySelectorAll('wbr')]
    expect(breaks).toHaveLength(4)
    for (const wbr of breaks) {
      expect(wbr.previousSibling?.textContent).toBe('/')
      // 넓은 화면은 한 줄이다 — wbr는 nowrap에서도 줄을 바꾸므로 거기서는 없어야 한다
      expect(wbr.className.split(' ')).toEqual(['hidden', 'max-md:inline'])
    }
  })

  it('has only the add button and the menu next to the name', async () => {
    const box = named(container, '이 폴더에 추가')[0].parentElement!
    expect([...box.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual([
      '이 폴더에 추가',
      `"${NAME}" 메뉴`
    ])
    await click(named(container, '이 폴더에 추가')[0])
    expect(actions.addItem).toHaveBeenCalledWith(7)
  })

  it('leaves adding in exactly one place on every width', async () => {
    const row = named(container, '이 폴더에 추가')[0]
    const inMenu = named(await openMenu(), '이 폴더에 추가')[0]
    expect(row.className).toContain('max-md:hidden')
    expect(inMenu.className.split(' ')).toEqual(expect.arrayContaining(['hidden', 'max-md:flex']))
    await click(inMenu)
    expect(actions.addItem).toHaveBeenCalledWith(7)
    expect(menu()).toBeNull()
  })

  it('sets and clears the color from the menu', async () => {
    await click(named(await openMenu(), '폴더 색상 2')[0])
    expect(actions.setColor).toHaveBeenLastCalledWith(7, FOLDER_COLORS[1])
    expect(menu()).toBeNull()
    await click(named(await openMenu(), '색 없음')[0])
    expect(actions.setColor).toHaveBeenLastCalledWith(7, null)
  })

  it('deletes only from the menu', async () => {
    expect(named(container, '폴더 삭제 (항목은 미분류로)')).toHaveLength(0)
    await click(named(await openMenu(), '폴더 삭제 (항목은 미분류로)')[0])
    expect(actions.remove).toHaveBeenCalledWith(7)
    expect(actions.toggleCollapse).not.toHaveBeenCalled()
  })

  it('keeps the name field focused after choosing rename', async () => {
    await click(named(await openMenu(), '이름 변경')[0])
    await settle()
    const input = container.querySelector('input')
    expect(input?.value).toBe(NAME)
    expect(document.activeElement).toBe(input)
  })

  it('returns the focus to the menu button when the menu is dismissed', async () => {
    await openMenu()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await settle()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(named(container, `"${NAME}" 메뉴`)[0])
  })
})
