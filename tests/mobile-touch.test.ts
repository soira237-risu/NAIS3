import { describe, expect, it } from 'vitest'
import { startsMouseDrag } from '../src/renderer/src/lib/dnd-sensors'
import {
  placeSuggestionPopup,
  SUGGESTION_POPUP_WIDTH,
  type ViewportBox
} from '../src/renderer/src/lib/popup-position'

const desktop: ViewportBox = { left: 0, top: 0, width: 1440, height: 900 }

/** prompt-editor.tsx가 예전에 쓰던 계산 그대로 */
function legacy(
  caret: { left: number; top: number; height: number },
  estimatedHeight: number,
  innerWidth: number,
  innerHeight: number
): { left: number; top: number } {
  let left = caret.left
  let top = caret.top + caret.height + 4
  left = Math.max(8, Math.min(left, innerWidth - 288))
  if (top + estimatedHeight > innerHeight - 8) top = caret.top - estimatedHeight - 4
  return { left, top }
}

describe('suggestion popup placement', () => {
  it('matches the previous desktop placement', () => {
    const cases = [
      { left: 100, top: 200, height: 20 },
      { left: 1400, top: 200, height: 20 },
      { left: 2, top: 860, height: 20 },
      { left: 700, top: 700, height: 20 }
    ]
    for (const caret of cases) {
      const placed = placeSuggestionPopup(caret, 226, desktop)
      expect({ left: placed.left, top: placed.top }).toEqual(legacy(caret, 226, 1440, 900))
      expect(placed.maxWidth).toBe(SUGGESTION_POPUP_WIDTH)
    }
  })

  it('keeps the popup inside a 390px phone screen', () => {
    const phone: ViewportBox = { left: 0, top: 0, width: 390, height: 844 }
    const placed = placeSuggestionPopup({ left: 370, top: 100, height: 20 }, 200, phone)
    expect(placed.left).toBeGreaterThanOrEqual(8)
    expect(placed.left + placed.maxWidth).toBeLessThanOrEqual(390)
  })

  it('shrinks the popup on screens narrower than its width', () => {
    const tiny: ViewportBox = { left: 0, top: 0, width: 280, height: 600 }
    const placed = placeSuggestionPopup({ left: 200, top: 100, height: 20 }, 200, tiny)
    expect(placed.left).toBe(8)
    expect(placed.maxWidth).toBe(264)
    expect(placed.left + placed.maxWidth).toBeLessThanOrEqual(280 - 8)
  })

  it('stays above a soft keyboard that shrinks the visible area', () => {
    // 레이아웃 높이 844 중 보이는 영역 460 — 커서가 그 바닥 근처
    const visible: ViewportBox = { left: 0, top: 0, width: 390, height: 460 }
    const placed = placeSuggestionPopup({ left: 40, top: 420, height: 20 }, 330, visible)
    expect(placed.top).toBeLessThan(420)
    expect(placed.top + 330).toBeLessThanOrEqual(420)
    expect(placed.top).toBeGreaterThanOrEqual(8)
  })

  it('pins to the top of the visible area when neither side has room', () => {
    const visible: ViewportBox = { left: 0, top: 120, width: 390, height: 300 }
    const placed = placeSuggestionPopup({ left: 40, top: 200, height: 20 }, 330, visible)
    expect(placed.top).toBe(128)
  })
})

describe('drag sensors', () => {
  it('lets mouse and pen start a drag right away but leaves touch to the delayed sensor', () => {
    expect(startsMouseDrag({ isPrimary: true, button: 0, pointerType: 'mouse' })).toBe(true)
    expect(startsMouseDrag({ isPrimary: true, button: 0, pointerType: 'pen' })).toBe(true)
    expect(startsMouseDrag({ isPrimary: true, button: 0, pointerType: 'touch' })).toBe(false)
    expect(startsMouseDrag({ isPrimary: true, button: 2, pointerType: 'mouse' })).toBe(false)
    expect(startsMouseDrag({ isPrimary: false, button: 0, pointerType: 'mouse' })).toBe(false)
  })
})
