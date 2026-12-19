// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CharacterOverlay } from '../src/renderer/src/components/character-overlay'
import { MobileUsageButton } from '../src/renderer/src/components/mobile-usage'
import { RefOverlay } from '../src/renderer/src/components/ref-overlay'
import { useCharactersStore } from '../src/renderer/src/stores/characters-store'
import { DEFAULT_REQUEST, useGenerationStore } from '../src/renderer/src/stores/generation-store'
import { useCharRefsStore, useVibesStore } from '../src/renderer/src/stores/refs-store'
import { useLanguageStore } from '../src/renderer/src/lib/i18n'
import type { NaisApi } from '../src/preload'
import type { CharRefItem } from '../src/shared/types'

let root: Root
let container: HTMLDivElement
const invoke = vi.fn()

const charRef = (id: number, enabled: boolean): CharRefItem => ({
  id,
  name: `Ref ${id}`,
  thumbnail: `THUMB${id}`,
  enabled,
  refType: 'character&style',
  strength: 1,
  fidelity: 1,
  folderId: null
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.nais = { invoke } as unknown as NaisApi
  useLanguageStore.setState({ lang: 'en' })
  useGenerationStore.setState({
    request: { ...DEFAULT_REQUEST, width: 1024, height: 1024, steps: 23 },
    source: null,
    batchCount: 1,
    anlasBalance: 17592,
    subscriptionTier: 'opus',
    // 7200초마다 1% = 하루 12%
    opusUsage: { percent: 87, isNegative: false, timeUntilNextPercent: 7200, purchasedPercent: 100 }
  })
  useVibesStore.setState({ items: [], folders: [] })
  useCharRefsStore.setState({ items: [], folders: [] })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  invoke.mockReset()
  vi.unstubAllGlobals()
})

const usageButton = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('button[data-mobile-usage]')
const popoverText = (): string =>
  document.querySelector('[role=dialog][data-state=open]')?.textContent ?? ''

describe('phone top bar usage', () => {
  it('shows the V5 gauge, extra usage and Anlas balance, without a cost while V5 is free', async () => {
    await act(async () => root.render(h(MobileUsageButton)))
    const text = usageButton()!.textContent
    expect(text).toContain('87%')
    expect(text).toContain('+100%')
    expect(text).toContain('17,592')
    expect(text).not.toMatch(/-\d/)
  })

  it('shows the cost of this generation and explains it when tapped', async () => {
    useCharRefsStore.setState({ items: [charRef(1, true)] })
    await act(async () => root.render(h(MobileUsageButton)))
    // V5 생성 자체는 게이지에서, 캐릭터 레퍼런스 1장은 5 Anlas
    expect(usageButton()!.textContent).toContain('-5')

    await act(async () => usageButton()!.click())
    const details = popoverText()
    expect(details).toContain('V5 Usage')
    expect(details).toContain('Refills about 12% per day')
    expect(details).toContain('Extra Usage +100%')
    // 생성은 게이지에서, 레퍼런스는 Anlas에서 — 둘 다 보인다
    expect(details).toContain('Deducted from the Opus V5 recharge gauge')
    expect(details).toContain('Estimated 5 Anlas (reference 5)')
    expect(details).toContain('Costs Anlas because: character reference')
  })

  it('counts V5 generations in Anlas once the gauge is depleted', async () => {
    useGenerationStore.setState({
      opusUsage: { percent: 0, isNegative: true, timeUntilNextPercent: 7200, purchasedPercent: 0 }
    })
    await act(async () => root.render(h(MobileUsageButton)))
    expect(usageButton()!.textContent).toContain('0%')
    expect(usageButton()!.textContent).toMatch(/-\d+/)
    await act(async () => usageButton()!.click())
    expect(popoverText()).toContain('Costs Anlas because: V5 gauge empty or unknown')
  })

  it('leaves the gauge out for non-Opus accounts and draws nothing without a token', async () => {
    useGenerationStore.setState({ subscriptionTier: 'scroll' })
    await act(async () => root.render(h(MobileUsageButton)))
    expect(usageButton()!.textContent).not.toContain('87%')
    expect(usageButton()!.textContent).toContain('17,592')

    await act(async () => useGenerationStore.setState({ anlasBalance: null }))
    expect(usageButton()).toBeNull()
  })
})

describe('reference image viewer', () => {
  const thumbButton = (): HTMLButtonElement =>
    container.querySelector<HTMLButtonElement>('button[aria-label="View image larger"]')!
  const viewer = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('[data-ref-image-viewer]')

  it('opens the original preview from the thumbnail and closes on Escape', async () => {
    useCharRefsStore.setState({ items: [charRef(7, true)] })
    let answer: (value: { image: string | null }) => void = () => {}
    invoke.mockImplementation((channel: string) =>
      channel === 'crefs:image'
        ? new Promise((resolve) => (answer = resolve))
        : Promise.resolve(undefined)
    )
    await act(async () => root.render(h(RefOverlay, { kind: 'charref' })))

    await act(async () => thumbButton().click())
    expect(invoke).toHaveBeenCalledWith('crefs:image', { id: 7 })
    const image = (): HTMLImageElement => viewer()!.querySelector('img')!
    // 받는 동안은 썸네일
    expect(image().src).toBe('data:image/webp;base64,THUMB7')
    expect(viewer()!.getAttribute('aria-label')).toBe('Ref 7')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close')

    await act(async () => answer({ image: 'FULL7' }))
    expect(image().src).toBe('data:image/webp;base64,FULL7')

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(viewer()).toBeNull()
    // 연 썸네일 버튼으로 포커스가 돌아온다
    expect(document.activeElement).toBe(thumbButton())
  })

  it('keeps the thumbnail when no original exists (encoded-only vibe)', async () => {
    useVibesStore.setState({
      items: [
        {
          id: 3,
          name: '',
          thumbnail: 'VTHUMB',
          enabled: true,
          strength: 0.6,
          infoExtracted: 1,
          encodedOnly: true,
          folderId: null
        }
      ]
    })
    invoke.mockResolvedValue({ image: null })
    await act(async () => root.render(h(RefOverlay, { kind: 'vibe' })))
    await act(async () => thumbButton().click())
    expect(invoke).toHaveBeenCalledWith('vibes:image', { id: 3 })
    expect(viewer()!.querySelector('img')!.src).toBe('data:image/webp;base64,VTHUMB')
    // 배경을 누르면 닫힌다
    await act(async () => viewer()!.click())
    expect(viewer()).toBeNull()
  })

  it('does not leave a hover preview behind after a touch tap', async () => {
    useCharRefsStore.setState({ items: [charRef(1, true)] })
    invoke.mockResolvedValue({ image: null })
    await act(async () => root.render(h(RefOverlay, { kind: 'charref' })))
    const floating = (): Element | null => document.querySelector('img.pointer-events-none.fixed')
    await act(async () => {
      thumbButton().dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' })
      )
    })
    expect(floating()).toBeNull()
    await act(async () => {
      thumbButton().dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })
      )
    })
    expect(floating()).not.toBeNull()
  })
})

describe('character card thumbnails', () => {
  const thumbButton = (): HTMLButtonElement =>
    container.querySelector<HTMLButtonElement>('button[aria-label="View image larger"]')!
  const floating = (): HTMLImageElement | null =>
    document.querySelector<HTMLImageElement>('img.pointer-events-none.fixed')

  beforeEach(() => {
    invoke.mockResolvedValue({ counts: [] })
    useCharactersStore.setState({
      items: [
        {
          id: 5,
          name: 'Sirius',
          prompt: 'girl',
          negativePrompt: '',
          enabled: true,
          center: { x: 0.5, y: 0.5 },
          folderId: null,
          thumbnail: 'CHAR5'
        }
      ],
      folders: []
    })
  })

  it('opens the thumbnail full screen on tap instead of a preview in the corner', async () => {
    await act(async () => root.render(h(CharacterOverlay)))
    await act(async () => {
      thumbButton().dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' })
      )
    })
    expect(floating()).toBeNull()
    await act(async () => thumbButton().click())
    const viewer = document.querySelector<HTMLElement>('[data-ref-image-viewer]')!
    expect(viewer.querySelector('img')!.src).toBe('data:image/webp;base64,CHAR5')
    expect(viewer.getAttribute('aria-label')).toBe('Sirius')
    // 캐릭터 카드에는 원본이 없어 받아 오지 않는다
    expect(invoke.mock.calls.some(([channel]) => String(channel).endsWith(':image'))).toBe(false)
    await act(async () => viewer.click())
    expect(document.querySelector('[data-ref-image-viewer]')).toBeNull()
    expect(document.activeElement).toBe(thumbButton())
  })

  it('keeps the mouse hover preview inside a narrow window', async () => {
    vi.stubGlobal('innerWidth', 390)
    await act(async () => root.render(h(CharacterOverlay)))
    const card = container.querySelector<HTMLElement>('[data-char-card]')!
    card.getBoundingClientRect = () =>
      ({ top: 100, bottom: 140, left: 0, right: 380, width: 380, height: 40 }) as DOMRect
    await act(async () => {
      thumbButton().dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })
      )
    })
    // 176px 미리보기가 390px 창 안에 든다 (오른쪽·왼쪽 어디에도 자리가 없으면 왼쪽 끝으로)
    const left = parseFloat(floating()!.style.left)
    expect(left).toBeGreaterThanOrEqual(8)
    expect(left + 176).toBeLessThanOrEqual(390 - 8)
  })
})
