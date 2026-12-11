// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { isTouchClick } from '../src/renderer/src/lib/touch-input'

function pointerDown(pointerType: string): void {
  const event = new Event('pointerdown', { bubbles: true }) as Event & { pointerType: string }
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  document.body.dispatchEvent(event)
}

const click = (init: { detail?: number; pointerType?: string }): { nativeEvent: Event } => {
  const event = new MouseEvent('click', { detail: init.detail ?? 1 })
  if (init.pointerType !== undefined)
    Object.defineProperty(event, 'pointerType', { value: init.pointerType })
  return { nativeEvent: event }
}

describe('isTouchClick', () => {
  it('uses the click pointerType when the browser provides it', () => {
    pointerDown('mouse')
    expect(isTouchClick(click({ pointerType: 'touch' }))).toBe(true)
    pointerDown('touch')
    expect(isTouchClick(click({ pointerType: 'mouse' }))).toBe(false)
    expect(isTouchClick(click({ pointerType: 'pen' }))).toBe(false)
  })

  it('falls back to the last pointerdown when click has no pointerType', () => {
    pointerDown('touch')
    expect(isTouchClick(click({}))).toBe(true)
    expect(isTouchClick(click({ pointerType: '' }))).toBe(true)
    pointerDown('mouse')
    expect(isTouchClick(click({}))).toBe(false)
  })

  it('never treats keyboard or programmatic clicks as touch', () => {
    pointerDown('touch')
    expect(isTouchClick(click({ detail: 0 }))).toBe(false)
    expect(isTouchClick(click({ detail: 0, pointerType: 'touch' }))).toBe(false)
  })
})

describe('history thumbnail delete button', () => {
  const source = readFileSync('src/renderer/src/components/history-panel.tsx', 'utf8')
  // 썸네일 위 삭제 버튼: 'ui.removeFromHistoryFilePreserved' 제목을 단 <span role="button">
  const title = source.indexOf("title={t('ui.removeFromHistoryFilePreserved')}")
  const start = source.lastIndexOf('<span', title)
  const block = source.slice(start, source.indexOf('</span>', title))

  it('finds the button in the source', () => {
    expect(title).toBeGreaterThan(-1)
    expect(block).toContain('role="button"')
  })

  it('is hidden on phone widths and on hover-less screens', () => {
    expect(block).toContain('max-md:hidden')
    expect(block).toContain('[@media(hover:none)]:hidden')
  })

  it('ignores finger taps before deleting', () => {
    const guard = block.indexOf('if (isTouchClick(e)) return')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(block.indexOf('deleteOne('))
  })
})

describe('dropdown row buttons on phone widths', () => {
  // 호버 때만 보이던 이름 바꾸기·복제·삭제 버튼: hover를 알리는 폰에서 투명한 채 눌리지 않게 폰 폭에서는 늘 보인다
  const hoverOnly = /className="[^"]*opacity-0[^"]*group-hover:opacity-100[^"]*"/g
  for (const file of ['scene-mode.tsx', 'prompt-preset-bar.tsx', 'resolution-picker.tsx']) {
    it(`${file} shows them on phone widths`, () => {
      const source = readFileSync(`src/renderer/src/components/${file}`, 'utf8')
      const classes = source.match(hoverOnly) ?? []
      expect(classes.length).toBeGreaterThan(0)
      for (const c of classes) expect(c).toContain('max-md:opacity-100')
    })
  }
})
