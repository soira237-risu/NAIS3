// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { PinchZoom } from '../src/renderer/src/components/pinch-zoom'
import {
  clampPan,
  DOUBLE_TAP_FALLBACK_ZOOM,
  doubleTapTarget,
  FIT,
  fittedSize,
  isDoubleTap,
  MAX_ZOOM,
  originalScale,
  pinch,
  swipeDirection,
  zoomAt
} from '../src/renderer/src/lib/pinch-zoom'

/** 상자 안의 점 p가 화면에 놓이는 곳 */
const screen = (s: { scale: number; x: number; y: number }, p: { x: number; y: number }) => ({
  x: s.x + s.scale * p.x,
  y: s.y + s.scale * p.y
})

describe('pinch zoom math', () => {
  it('spreading two fingers scales by the distance ratio around their midpoint', () => {
    const next = pinch(FIT, { x: -40, y: 0 }, { x: 40, y: 0 }, { x: -120, y: 0 }, { x: 120, y: 0 })
    expect(next.scale).toBe(3)
    // 가운데(0,0) 아래 그림은 그대로 가운데에
    expect(screen(next, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 })
  })

  it('keeps the picture under the fingers when they also move', () => {
    const start = { scale: 2, x: 30, y: -10 }
    const a0 = { x: 0, y: 0 }
    const b0 = { x: 100, y: 0 }
    const m0 = { x: 50, y: 0 }
    const content = { x: (m0.x - start.x) / start.scale, y: (m0.y - start.y) / start.scale }
    const next = pinch(start, a0, b0, { x: 20, y: 40 }, { x: 220, y: 40 })
    expect(next.scale).toBe(4)
    const at = screen(next, content)
    expect(at.x).toBeCloseTo(120)
    expect(at.y).toBeCloseTo(40)
  })

  it('never zooms below fit or above the maximum', () => {
    expect(
      pinch(FIT, { x: -100, y: 0 }, { x: 100, y: 0 }, { x: -10, y: 0 }, { x: 10, y: 0 }).scale
    ).toBe(1)
    expect(
      pinch(FIT, { x: -1, y: 0 }, { x: 1, y: 0 }, { x: -500, y: 0 }, { x: 500, y: 0 }).scale
    ).toBe(MAX_ZOOM)
  })

  it('zoomAt keeps the tapped point fixed', () => {
    const next = zoomAt(FIT, { x: 60, y: -30 }, 2.5)
    expect(screen(next, { x: 60, y: -30 })).toEqual({ x: 60, y: -30 })
  })

  it('clamps panning to the picture edges and recentres smaller pictures', () => {
    const box = { width: 348, height: 704 }
    const content = fittedSize({ width: 832, height: 1216 }, box)
    expect(content.width).toBeCloseTo(348)
    const clamped = clampPan({ scale: 3, x: 9999, y: -9999 }, content, box)
    expect(clamped.x).toBeCloseTo((348 * 3 - 348) / 2)
    expect(clamped.y).toBeCloseTo(-(content.height * 3 - 704) / 2)
    // 세로로 상자보다 작은 그림(배율 1.2)은 세로로 움직이지 않는다
    expect(clampPan({ scale: 1.2, x: 0, y: 50 }, content, box).y).toBe(0)
    expect(clampPan({ scale: 1, x: 40, y: 40 }, content, box)).toEqual(FIT)
  })

  it('double tap goes to original pixels and back to fit', () => {
    const box = { width: 348, height: 704 }
    const natural = { width: 832, height: 1216 }
    const original = originalScale(natural, box)
    expect(original).toBeCloseTo(832 / 348)
    const zoomed = doubleTapTarget(FIT, { x: 10, y: 20 }, original)
    expect(zoomed.scale).toBeCloseTo(original)
    expect(screen(zoomed, { x: 10, y: 20 })).toEqual({ x: 10, y: 20 })
    expect(doubleTapTarget(zoomed, { x: 0, y: 0 }, original)).toEqual(FIT)
    // 이미 상자보다 작은 그림은 원본이 맞춤과 같아 대신 고정 배율로
    expect(originalScale({ width: 200, height: 300 }, box)).toBe(DOUBLE_TAP_FALLBACK_ZOOM)
  })

  it('recognises double taps and horizontal swipes', () => {
    expect(isDoubleTap(null, { time: 100, x: 0, y: 0 })).toBe(false)
    expect(isDoubleTap({ time: 100, x: 0, y: 0 }, { time: 350, x: 10, y: 10 })).toBe(true)
    expect(isDoubleTap({ time: 100, x: 0, y: 0 }, { time: 450, x: 0, y: 0 })).toBe(false)
    expect(isDoubleTap({ time: 100, x: 0, y: 0 }, { time: 200, x: 80, y: 0 })).toBe(false)
    expect(swipeDirection(-120, 10, 200)).toBe(1)
    expect(swipeDirection(120, -20, 200)).toBe(-1)
    expect(swipeDirection(40, 0, 200)).toBe(0)
    expect(swipeDirection(-120, 90, 200)).toBe(0)
    expect(swipeDirection(-120, 0, 900)).toBe(0)
  })
})

describe('PinchZoom on wide screens', () => {
  it('renders the children as they are, without a wrapper', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () =>
      root.render(h(PinchZoom, { enabled: false, resetKey: 'a' }, h('img', { alt: '' })))
    )
    expect(container.innerHTML).toBe('<img alt="">')
    await act(async () =>
      root.render(h(PinchZoom, { enabled: true, resetKey: 'a' }, h('img', { alt: '' })))
    )
    const surface = container.querySelector('[data-pinch-zoom]')
    expect(surface?.className).toContain('touch-none')
    expect(surface?.querySelector('img')).not.toBeNull()
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })
})

describe('PinchZoom touch moves', () => {
  async function mount(): Promise<{
    pointer: (type: string, x: number) => Promise<void>
    touchMove: () => boolean
    done: () => Promise<void>
  }> {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () =>
      root.render(h(PinchZoom, { enabled: true, resetKey: 'a' }, h('img', { alt: '' })))
    )
    const surface = container.querySelector('[data-pinch-zoom]') as HTMLElement
    const pointer = (type: string, x: number): Promise<void> =>
      act(async () => {
        surface.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: 1,
            pointerType: 'touch',
            clientX: x,
            clientY: 0
          })
        )
      })
    /** 브라우저가 pointermove 다음에 보내는 touchmove — 소비됐는지 돌려준다 */
    const touchMove = (): boolean => {
      const e = new Event('touchmove', { bubbles: true, cancelable: true })
      surface.dispatchEvent(e)
      return e.defaultPrevented
    }
    const done = async (): Promise<void> => {
      await act(async () => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
    return { pointer, touchMove, done }
  }

  // 소비하지 않으면 Chrome이 손을 뗀 뒤 안 보이는 관성 스크롤을 돌리고, 그동안의 다음 탭(닫기 버튼 등)을 삼킨다
  it('consumes the touch moves of a swipe so the browser starts no fling', async () => {
    const { pointer, touchMove, done } = await mount()
    await pointer('pointerdown', 100)
    await pointer('pointermove', 104)
    expect(touchMove()).toBe(false)
    await pointer('pointermove', 60)
    expect(touchMove()).toBe(true)
    await pointer('pointerup', 20)
    expect(touchMove()).toBe(false)
    await done()
  })

  it('leaves a finger that stays put alone, so taps and long presses still work', async () => {
    const { pointer, touchMove, done } = await mount()
    await pointer('pointerdown', 100)
    await pointer('pointermove', 103)
    expect(touchMove()).toBe(false)
    await pointer('pointerup', 103)
    await done()
  })
})
