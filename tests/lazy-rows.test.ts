// @vitest-environment happy-dom
import { act, createElement as h, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LazyRow, LazyRows } from '../src/renderer/src/components/lazy-row'
import { LAZY_FIRST_ROWS, LAZY_MARGIN, ROW_HEIGHT_VAR } from '../src/renderer/src/lib/lazy-rows'

const ROW = 50
const VIEW = 400

/** Lays rows out one under another inside a scroll box of VIEW px */
let scroller: HTMLElement
let root: Root
interface FakeObserver {
  fire: (rows: [HTMLElement, boolean][]) => void
  observed: Set<Element>
}
const observers: FakeObserver[] = []
let hidden: boolean

const cells = (): HTMLElement[] => [...scroller.querySelectorAll<HTMLElement>('.list > div')]
const drawn = (): number[] => cells().flatMap((el, i) => (el.childElementCount > 0 ? [i] : []))
const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from }, (_, i) => from + i)

beforeEach(() => {
  observers.length = 0
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  hidden = false
  scroller = document.createElement('div')
  scroller.style.overflowY = 'auto'
  document.body.append(scroller)
  Object.defineProperty(scroller, 'clientHeight', { get: () => (hidden ? 0 : VIEW) })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this === scroller) return new DOMRect(0, 0, 300, VIEW)
    const index = cells().indexOf(this)
    return new DOMRect(0, index * ROW - scroller.scrollTop, 300, ROW)
  })
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observed = new Set<Element>()
      constructor(
        private readonly callback: (entries: unknown[]) => void,
        readonly options: IntersectionObserverInit
      ) {
        observers.push(this)
      }
      observe(el: Element): void {
        this.observed.add(el)
      }
      unobserve(el: Element): void {
        this.observed.delete(el)
      }
      disconnect(): void {
        this.observed.clear()
      }
      fire(rows: [HTMLElement, boolean][]): void {
        this.callback(
          rows.map(([target, isIntersecting]) => ({
            target,
            isIntersecting,
            boundingClientRect: { height: ROW }
          }))
        )
      }
    }
  )
  root = createRoot(scroller)
})

afterEach(() => {
  act(() => root.unmount())
  scroller.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function list(ids: number[], options: { keep?: number; restore?: number } = {}): ReactNode {
  return h(LazyRows, {
    className: 'list',
    rowHeight: 42,
    restoreScroll: options.restore === undefined ? undefined : () => options.restore!,
    children: ids.map((id) =>
      h(LazyRow, {
        key: id,
        keep: options.keep === id,
        children: (entering: boolean) =>
          h('input', { 'data-id': id, 'data-entering': String(entering) })
      })
    )
  })
}

const render = (node: ReactNode): void => act(() => root.render(node))
/** Rows 0..n-1 whose box touches the visible part plus the margin */
const NEAR = Math.floor((VIEW + LAZY_MARGIN) / ROW) + 1

describe('LazyRows', () => {
  it('draws only the rows near the visible part and keeps a box for the rest', () => {
    render(list(range(0, 500)))
    expect(cells()).toHaveLength(500)
    expect(drawn()).toEqual(range(0, NEAR))
    expect(observers[0].observed.size).toBe(500)
    expect(cells()[400].style.height).toContain(ROW_HEIGHT_VAR)
    expect(
      scroller.querySelector<HTMLElement>('.list')!.style.getPropertyValue(ROW_HEIGHT_VAR)
    ).toBe('42px')
    expect(cells()[0].style.height).toBe('')
  })

  it('follows scrolling: draws rows that come near and empties rows that left', () => {
    render(list(range(0, 500)))
    act(() =>
      observers[0].fire([
        [cells()[100], true],
        [cells()[0], false]
      ])
    )
    expect(drawn()).toEqual([...range(1, NEAR), 100])
    // The box of a row that is gone keeps the height rows really have
    expect(
      scroller.querySelector<HTMLElement>('.list')!.style.getPropertyValue(ROW_HEIGHT_VAR)
    ).toBe(`${ROW}px`)
  })

  it('does not empty a row that is being typed in, or one that must be kept', () => {
    render(list(range(0, 500), { keep: 1 }))
    cells()[0].querySelector('input')!.focus()
    act(() =>
      observers[0].fire([
        [cells()[0], false],
        [cells()[1], false],
        [cells()[2], false]
      ])
    )
    expect(drawn()).toEqual([0, 1, ...range(3, NEAR)])
    // No longer kept, but it has not left again: it stays until it does
    render(list(range(0, 500)))
    expect(drawn()).toContain(1)
  })

  it('draws a kept row wherever it is', () => {
    render(list(range(0, 500), { keep: 450 }))
    expect(drawn()).toEqual([...range(0, NEAR), 450])
  })

  it('animates only rows added to a list that is already on screen', () => {
    render(list(range(1, 500)))
    act(() => observers[0].fire([[cells()[200], true]]))
    render(list(range(0, 500)))
    const entering = [...scroller.querySelectorAll('[data-entering=true]')]
    expect(entering.map((el) => el.getAttribute('data-id'))).toEqual(['0'])
  })

  it('returns to the kept scroll position before measuring', () => {
    render(list(range(0, 500), { restore: 10_000 }))
    expect(scroller.scrollTop).toBe(10_000)
    const first = (10_000 - LAZY_MARGIN) / ROW - 1
    expect(drawn()).toEqual(range(first, first + NEAR + LAZY_MARGIN / ROW + 1))
  })

  it('draws the first rows while hidden and keeps rows when the list gets hidden', () => {
    hidden = true
    render(list(range(0, 500)))
    expect(drawn()).toEqual(range(0, LAZY_FIRST_ROWS))
    act(() => observers[0].fire(cells().map((el) => [el, false])))
    expect(drawn()).toEqual(range(0, LAZY_FIRST_ROWS))
  })

  it('stops watching rows that are removed', () => {
    render(list(range(0, 500)))
    render(list(range(0, 3)))
    expect(observers[0].observed.size).toBe(3)
    expect(drawn()).toEqual([0, 1, 2])
  })
})
