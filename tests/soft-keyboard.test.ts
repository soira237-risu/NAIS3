// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createSoftKeyboardTracker,
  SOFT_KEYBOARD_MIN_HEIGHT,
  TABLET_SHORT_HEIGHT,
  useSoftKeyboard,
  watchSoftKeyboard
} from '../src/renderer/src/lib/soft-keyboard'

const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()))

function stubPointer(coarse: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(pointer: coarse)' ? coarse : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {}
  }))
}

function stubVisualViewport(height: number): EventTarget & { height: number; scale: number } {
  const vv = Object.assign(new EventTarget(), { height, scale: 1 })
  vi.stubGlobal('visualViewport', vv)
  return vv
}

async function resize(vv: EventTarget & { height: number }, height: number): Promise<void> {
  vv.height = height
  vv.dispatchEvent(new Event('resize'))
  await frame()
}

function field(tag: 'textarea' | 'button' = 'textarea'): HTMLElement {
  const el = document.createElement(tag)
  document.body.append(el)
  return el
}

beforeEach(() => {
  vi.stubGlobal('innerWidth', 390)
})

afterEach(() => {
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-soft-keyboard')
  vi.unstubAllGlobals()
})

describe('soft keyboard tracker', () => {
  it('is closed until the visible height drops while typing', () => {
    const track = createSoftKeyboardTracker()
    expect(track({ width: 390, height: 844, typing: false })).toBe(false)
    // 포커스만으로는 열린 것이 아니다 (키보드가 아직 올라오지 않았다)
    expect(track({ width: 390, height: 844, typing: true })).toBe(false)
    expect(track({ width: 390, height: 524, typing: true })).toBe(true)
  })

  it('closes when the height comes back although the field keeps focus', () => {
    // Android: 뒤로가기로 키보드를 내리면 포커스는 입력칸에 남는다
    const track = createSoftKeyboardTracker()
    track({ width: 390, height: 844, typing: true })
    expect(track({ width: 390, height: 524, typing: true })).toBe(true)
    expect(track({ width: 390, height: 844, typing: true })).toBe(false)
    expect(track({ width: 390, height: 524, typing: true })).toBe(true)
  })

  it('closes when focus leaves the field before the keyboard is gone', () => {
    const track = createSoftKeyboardTracker()
    track({ width: 390, height: 844, typing: true })
    track({ width: 390, height: 524, typing: true })
    expect(track({ width: 390, height: 524, typing: false })).toBe(false)
  })

  it('ignores the address bar folding and unfolding', () => {
    const track = createSoftKeyboardTracker()
    track({ width: 390, height: 780, typing: true })
    expect(track({ width: 390, height: 724, typing: true })).toBe(false)
    expect(track({ width: 390, height: 780, typing: true })).toBe(false)
    // 주소창이 접혀 더 커진 높이가 새 기준이 된다
    expect(track({ width: 390, height: 836, typing: true })).toBe(false)
    expect(track({ width: 390, height: 836 - SOFT_KEYBOARD_MIN_HEIGHT + 1, typing: true })).toBe(
      false
    )
    expect(track({ width: 390, height: 836 - SOFT_KEYBOARD_MIN_HEIGHT, typing: true })).toBe(true)
  })

  it('takes a new baseline when the width changes', () => {
    const track = createSoftKeyboardTracker()
    track({ width: 390, height: 844, typing: true })
    // 회전: 높이가 크게 줄어도 키보드 때문이 아니다
    expect(track({ width: 700, height: 390, typing: true })).toBe(false)
    expect(track({ width: 700, height: 190, typing: true })).toBe(true)
    expect(track({ width: 390, height: 844, typing: true })).toBe(false)
  })
})

describe('watchSoftKeyboard', () => {
  it('reports the keyboard from the visible height, not from focus alone', async () => {
    stubPointer(true)
    const vv = stubVisualViewport(844)
    const onChange = vi.fn()
    const off = watchSoftKeyboard(onChange)
    field().focus()
    await frame()
    expect(onChange).not.toHaveBeenCalled()
    await resize(vv, 524)
    expect(onChange).toHaveBeenLastCalledWith(true)
    // 뒤로가기로 키보드만 내림 — 포커스는 그대로
    await resize(vv, 844)
    expect(onChange).toHaveBeenLastCalledWith(false)
    expect(document.activeElement?.tagName).toBe('TEXTAREA')
    expect(onChange).toHaveBeenCalledTimes(2)
    off()
  })

  it('closes as soon as focus moves to a button', async () => {
    stubPointer(true)
    const vv = stubVisualViewport(844)
    const onChange = vi.fn()
    const off = watchSoftKeyboard(onChange)
    field().focus()
    await resize(vv, 524)
    expect(onChange).toHaveBeenLastCalledWith(true)
    field('button').focus()
    await frame()
    expect(onChange).toHaveBeenLastCalledWith(false)
    off()
  })

  it('counts as open on a tablet only when little room is left above the keyboard', async () => {
    stubPointer(true)
    // 세워 둔 태블릿: 키보드 위로 넉넉히 남는다
    const upright = stubVisualViewport(1180)
    const onChange = vi.fn()
    let off = watchSoftKeyboard(onChange, TABLET_SHORT_HEIGHT)
    field().focus()
    await resize(upright, 860)
    expect(onChange).not.toHaveBeenCalled()
    off()
    // 눕혀 둔 태블릿
    const lying = stubVisualViewport(768)
    off = watchSoftKeyboard(onChange, TABLET_SHORT_HEIGHT)
    await resize(lying, 400)
    expect(onChange).toHaveBeenLastCalledWith(true)
    await resize(lying, 768)
    expect(onChange).toHaveBeenLastCalledWith(false)
    off()
  })

  it('stays closed on a mouse device however the window is resized', async () => {
    stubPointer(false)
    const vv = stubVisualViewport(844)
    const onChange = vi.fn()
    const off = watchSoftKeyboard(onChange)
    field().focus()
    await resize(vv, 400)
    expect(onChange).not.toHaveBeenCalled()
    off()
  })

  it('falls back to the window height without visualViewport', async () => {
    stubPointer(true)
    vi.stubGlobal('visualViewport', undefined)
    vi.stubGlobal('innerHeight', 844)
    const onChange = vi.fn()
    const off = watchSoftKeyboard(onChange)
    field().focus()
    vi.stubGlobal('innerHeight', 500)
    window.dispatchEvent(new Event('resize'))
    await frame()
    expect(onChange).toHaveBeenLastCalledWith(true)
    off()
  })

  it('stops reporting once removed', async () => {
    stubPointer(true)
    const vv = stubVisualViewport(844)
    const onChange = vi.fn()
    const off = watchSoftKeyboard(onChange)
    field().focus()
    off()
    await resize(vv, 524)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('useSoftKeyboard', () => {
  it('marks <html> while the keyboard is up and clears the mark on unmount', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    stubPointer(true)
    const vv = stubVisualViewport(844)
    const seen: boolean[] = []
    function Probe(): null {
      seen.push(useSoftKeyboard())
      return null
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => root.render(h(Probe)))
    field().focus()
    await act(async () => resize(vv, 524))
    expect(seen.at(-1)).toBe(true)
    expect(document.documentElement.hasAttribute('data-soft-keyboard')).toBe(true)
    await act(async () => resize(vv, 844))
    expect(seen.at(-1)).toBe(false)
    expect(document.documentElement.hasAttribute('data-soft-keyboard')).toBe(false)
    await act(async () => resize(vv, 524))
    expect(document.documentElement.hasAttribute('data-soft-keyboard')).toBe(true)
    await act(async () => root.unmount())
    expect(document.documentElement.hasAttribute('data-soft-keyboard')).toBe(false)
  })
})

describe('prompt tab while the keyboard is up', () => {
  const css = readFileSync('src/renderer/src/assets/main.css', 'utf8').replace(/\r\n/g, '\n')
  const panel = readFileSync('src/renderer/src/components/prompt-panel.tsx', 'utf8')

  it('folds only at phone width and only while a prompt field has focus', () => {
    const compactOnly = css.indexOf(':where(html[data-compact])')
    const start = css.indexOf('&[data-soft-keyboard]')
    // Nested in the block for phone and tablet width, which runs to the end of the file
    expect(compactOnly).toBeGreaterThan(-1)
    expect(start).toBeGreaterThan(compactOnly)
    expect(css.slice(compactOnly, start)).not.toMatch(/^\}/m)
    const rule = css.slice(start)
    const selector = rule.slice(0, rule.indexOf('{'))
    expect(selector).toContain('[data-prompt-panel]:has([data-prompt-field]:focus-within)')
    expect(selector).toContain('[data-keyboard-fold]')
    expect(selector).toContain('[data-prompt-field]:not(:focus-within)')
  })

  it('keeps the marks the rule depends on in the prompt panel', () => {
    expect(panel).toContain('data-prompt-panel')
    // 포지티브, 네거티브, 나눠 쓰기의 칸
    expect(panel.match(/data-prompt-field/g)?.length).toBeGreaterThanOrEqual(3)
    // 소스 배너, 프리셋, 도구 줄, 빠른 설정, 유료 안내
    expect(panel.match(/<\w[\w.]*\s+data-keyboard-fold/g)?.length ?? 0).toBeGreaterThanOrEqual(4)
  })
})
