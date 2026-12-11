// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Scene } from '@shared/types'
import type { NaisApi } from '../src/preload/index'
import { FolderListView } from '../src/renderer/src/components/folder-list-view'
import { SceneMode } from '../src/renderer/src/components/scene-mode'
import { SortableList, SortableRow } from '../src/renderer/src/components/sortable-list'
import { TooltipProvider } from '../src/renderer/src/components/ui/tooltip'
import {
  mouseDragListeners,
  signalTouchDragStart,
  TOUCH_DRAG_DELAY_MS,
  touchDragListeners
} from '../src/renderer/src/lib/dnd-sensors'
import { buildDisplayRows } from '../src/renderer/src/lib/folder-list'
import { useScenesStore } from '../src/renderer/src/stores/scenes-store'

let root: Root
let container: HTMLDivElement
let vibrate: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vibrate = vi.fn(() => true)
  Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true })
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

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function touch(target: Element, type: string, x: number, y: number): void {
  const point = { clientX: x, clientY: y, identifier: 0, target }
  const touches = type === 'touchend' ? [] : [point]
  target.dispatchEvent(
    new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches: touches as unknown as Touch[],
      changedTouches: [point] as unknown as Touch[]
    })
  )
}

/** 손가락을 대고 hold ms 동안 가만히 있다가 아래로 30px 민다 */
async function fingerDrag(target: Element, hold: number): Promise<void> {
  await act(async () => touch(target, 'touchstart', 10, 10))
  if (hold > 0) await act(async () => wait(hold))
  await act(async () => touch(target, 'touchmove', 10, 14))
  await act(async () => touch(target, 'touchmove', 10, 40))
}

async function fingerUp(target: Element): Promise<void> {
  await act(async () => touch(target, 'touchend', 10, 40))
}

async function mouseDrag(target: Element): Promise<void> {
  const init = { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerType: 'mouse' }
  await act(async () => {
    target.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: 10, clientY: 10 }))
  })
  await act(async () => {
    document.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: 10, clientY: 40 }))
  })
}

async function mouseUp(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        pointerType: 'mouse',
        clientX: 10,
        clientY: 40
      })
    )
  })
}

describe('drag listener split', () => {
  const listeners = { onPointerDown: vi.fn(), onTouchStart: vi.fn() }

  it('keeps only the mouse/pen activator for rows', () => {
    expect(mouseDragListeners(listeners)).toEqual({ onPointerDown: listeners.onPointerDown })
  })

  it('keeps only the touch activator for handles', () => {
    expect(touchDragListeners(listeners)).toEqual({ onTouchStart: listeners.onTouchStart })
  })

  it('passes through a disabled sortable', () => {
    expect(mouseDragListeners(undefined)).toBeUndefined()
    expect(touchDragListeners(undefined)).toBeUndefined()
  })

  it('vibrates only when a finger started the drag', () => {
    signalTouchDragStart({ activatorEvent: new PointerEvent('pointerdown') })
    expect(vibrate).not.toHaveBeenCalled()
    signalTouchDragStart({ activatorEvent: new TouchEvent('touchstart') })
    expect(vibrate).toHaveBeenCalledWith(10)
  })
})

describe('dropdown rows (presets, casts)', () => {
  async function renderList(): Promise<HTMLElement[]> {
    await act(async () =>
      root.render(
        h(
          SortableList<number>,
          { ids: [1, 2], onReorder: () => {} },
          h(SortableRow, { id: 1 }, h('div', { 'data-body': '' }, 'first')),
          h(SortableRow, { id: 2 }, h('div', { 'data-body': '' }, 'second'))
        )
      )
    )
    return [...container.querySelectorAll<HTMLElement>('[aria-roledescription="sortable"]')]
  }

  it('ignores a finger held on the row body, even past the long-press delay', async () => {
    const [row] = await renderList()
    const body = row.querySelector('[data-body]')!
    await fingerDrag(body, TOUCH_DRAG_DELAY_MS + 80)
    expect(vibrate).not.toHaveBeenCalled()
    expect(row.style.opacity).toBe('')
    await fingerUp(body)
  })

  it('drags right away from the touch handle', async () => {
    const [row] = await renderList()
    const handle = row.querySelector('[data-touch-drag-handle]')!
    expect(handle.className).toContain('touch-none')
    await fingerDrag(handle, 0)
    expect(vibrate).toHaveBeenCalledTimes(1)
    expect(row.style.opacity).toBe('0.6')
    await fingerUp(handle)
  })

  it('still drags with the mouse from anywhere on the row', async () => {
    const [row] = await renderList()
    await mouseDrag(row.querySelector('[data-body]')!)
    expect(row.style.opacity).toBe('0.6')
    expect(vibrate).not.toHaveBeenCalled()
    await mouseUp()
  })
})

describe('character cards in folder lists', () => {
  type Item = { id: number; folderId: number | null; name: string }
  const items: Item[] = [
    { id: 1, folderId: null, name: 'A' },
    { id: 2, folderId: null, name: 'B' }
  ]

  async function renderCards(expandedId: number | null = null): Promise<HTMLElement[]> {
    await act(async () =>
      root.render(
        h(FolderListView<Item>, {
          rows: buildDisplayRows([], items),
          searching: false,
          expandedId,
          folderActions: {
            rename: () => {},
            toggleCollapse: () => {},
            setColor: () => {},
            remove: () => {},
            addItem: () => {}
          },
          onMove: () => {},
          renderHeader: (item) => h('div', { 'data-body': '' }, item.name),
          emptyText: 'empty'
        })
      )
    )
    return [...container.querySelectorAll<HTMLElement>('[data-body]')].map((b) =>
      b.closest<HTMLElement>('.overflow-hidden')!
    )
  }

  it('does not drag a card from its body with a finger', async () => {
    const [card] = await renderCards()
    const body = card.querySelector('[data-body]')!
    await fingerDrag(body, TOUCH_DRAG_DELAY_MS + 80)
    expect(vibrate).not.toHaveBeenCalled()
    expect(card.className).not.toContain('opacity-75')
    await fingerUp(body)
  })

  it('drags a card from its touch handle', async () => {
    const [card] = await renderCards()
    const handle = card.querySelector('[data-touch-drag-handle]')!
    await fingerDrag(handle, 0)
    expect(vibrate).toHaveBeenCalledTimes(1)
    expect(card.className).toContain('opacity-75')
    await fingerUp(handle)
  })

  it('keeps an inert handle on an expanded card so its width does not jump', async () => {
    const [card] = await renderCards(1)
    const handle = card.querySelector('[data-touch-drag-handle]')!
    expect(handle.className).not.toContain('touch-none')
    await fingerDrag(handle, 0)
    expect(vibrate).not.toHaveBeenCalled()
    await fingerUp(handle)
  })
})

describe('scene card grid', () => {
  const scene = (id: number): Scene => ({
    id,
    presetId: 1,
    name: `scene ${id}`,
    prompt: '',
    negativePrompt: '',
    width: 832,
    height: 1216,
    reserveCount: 0,
    reserves: {},
    thumbnailUrl: '',
    thumbnailPath: '',
    imageCount: 0,
    hasFavorite: false
  })

  async function renderGrid(editMode: boolean): Promise<HTMLElement> {
    useScenesStore.setState({
      scenes: [scene(1), scene(2)],
      selectedId: null,
      editMode,
      loadPresets: vi.fn(async () => {})
    })
    await act(async () => root.render(h(TooltipProvider, null, h(SceneMode))))
    return container.querySelector<HTMLElement>('[aria-roledescription="sortable"]')!
  }

  it('does not move a scene when a finger rests and then scrolls', async () => {
    const card = await renderGrid(false)
    await fingerDrag(card, TOUCH_DRAG_DELAY_MS + 80)
    expect(vibrate).not.toHaveBeenCalled()
    expect(card.className).not.toContain('shadow-xl')
    await fingerUp(card)
  })

  it('lets a finger reorder scenes by long press in edit mode', async () => {
    const card = await renderGrid(true)
    await fingerDrag(card, TOUCH_DRAG_DELAY_MS + 80)
    expect(vibrate).toHaveBeenCalledTimes(1)
    expect(card.className).toContain('shadow-xl')
    await fingerUp(card)
  })

  it('still lets the mouse reorder scenes outside edit mode', async () => {
    const card = await renderGrid(false)
    await mouseDrag(card)
    expect(card.className).toContain('shadow-xl')
    await mouseUp()
  })
})
