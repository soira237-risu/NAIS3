import { useEffect, useRef, type RefObject } from 'react'
import { isTextEntry } from './compact'

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * 폰 폭에서 화면을 덮는 시트(프롬프트 탭의 캐릭터·조각·바이브·레퍼런스 오버레이)의 포커스.
 * 열리면 시트의 첫 조작 요소(닫기 버튼)로 옮기고 — 연 버튼은 시트 아래로 가려진다 — 닫히면 연 버튼으로
 * 돌려준다. 첫 요소가 글 입력칸이 아니어서 열자마자 가상 키보드가 올라오지 않는다.
 * enabled가 false(넓은 화면)이면 아무것도 하지 않는다 — 넓은 화면의 오버레이는 원래대로 포커스를 두지 않는다
 */
export function useCompactSheetFocus(
  open: boolean,
  enabled: boolean,
  sheet: RefObject<HTMLElement | null>
): void {
  const opener = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!enabled) return
    if (open) {
      if (!opener.current && document.activeElement instanceof HTMLElement)
        opener.current = document.activeElement
      const frame = requestAnimationFrame(() => {
        const root = sheet.current
        if (!root || root.contains(document.activeElement)) return
        root.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true })
      })
      return () => cancelAnimationFrame(frame)
    }
    const el = opener.current
    opener.current = null
    if (el?.isConnected) el.focus({ preventScroll: true })
    return undefined
  }, [open, enabled, sheet])
}

/**
 * 가상 키보드가 올라와 보이는 영역이 줄면, 포커스가 있는 입력칸을 그 영역 안으로 다시 스크롤한다.
 * 브라우저는 포커스를 줄 때 한 번 맞추지만, 그 뒤 키보드 때문에 상자 높이가 줄면 입력칸이 아래로 밀려
 * 가려진다(폰 폭 셸은 보이는 영역 높이에 맞춰 줄어든다). 해제 함수를 돌려준다
 */
export function keepFocusedFieldVisible(): () => void {
  const vv = window.visualViewport
  let frame = 0
  const reveal = (): void => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const el = document.activeElement
      if (isTextEntry(el) && el instanceof HTMLElement) el.scrollIntoView({ block: 'nearest' })
    })
  }
  vv?.addEventListener('resize', reveal)
  window.addEventListener('resize', reveal)
  return () => {
    cancelAnimationFrame(frame)
    vv?.removeEventListener('resize', reveal)
    window.removeEventListener('resize', reveal)
  }
}
