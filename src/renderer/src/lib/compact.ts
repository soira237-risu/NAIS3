import { useSyncExternalStore } from 'react'

/**
 * 폰 폭("compact") 판정 — Tailwind 기본 분기 `md`(48rem = 768px)와 같은 경계다.
 * CSS의 `max-md:`와 JS가 같은 순간에 바뀌도록 Tailwind가 만드는 질의(`width < 48rem`)를 그대로 쓴다.
 * Electron 창은 최소 폭이 1080px이라 compact가 될 일이 없으므로 폭만 본다.
 */
export const COMPACT_QUERY = '(width < 48rem)'

function compactMedia(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(COMPACT_QUERY)
    : null
}

export function isCompactViewport(): boolean {
  return compactMedia()?.matches ?? false
}

function subscribe(onChange: () => void): () => void {
  const media = compactMedia()
  if (!media) return () => {}
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

/** 폭이 768px 미만이면 true. 창 크기·회전이 바뀌면 다시 그린다 */
export function useCompactLayout(): boolean {
  return useSyncExternalStore(subscribe, isCompactViewport, () => false)
}

/**
 * Electron이 아닌 실행 환경(브라우저 개발 모드, 앞으로의 서버 모드)인지.
 * preload가 주는 Electron API에는 `runtime`이 없고, 그 밖의 구현은 'browser'·'server' 같은 값을 단다.
 * 아직 타입에 없는 값이 와도 깨지지 않게 '값이 있는지'만 본다.
 */
export function isWebRuntime(): boolean {
  return typeof window !== 'undefined' && window.nais?.runtime !== undefined
}

/**
 * 파일 탐색기 열기·저장 폴더 선택·웹 탭(<webview>)·자동 업데이트처럼 Electron 창에서만 되는 기능을
 * 보여 줄지. 브라우저·서버 실행에서는 메인 프로세스가 열 창이 없어 눌러도 아무 일이 없으므로 숨긴다.
 */
export function hasDesktopShell(): boolean {
  return !isWebRuntime()
}

/** NAIS3 서버에 붙은 웹 클라이언트인지 — 토큰 저장 방식처럼 서버에서만 사실이 다른 안내에 쓴다 */
export function isServerRuntime(): boolean {
  return typeof window !== 'undefined' && window.nais?.runtime === 'server'
}

/**
 * 보이는 영역의 높이(px). iOS Safari는 가상 키보드가 올라와도 레이아웃 높이(100dvh)를 줄이지 않고
 * 보이는 영역만 줄여, 하단에 고정한 입력창·생성 버튼이 키보드 뒤로 숨는다. 그 높이에 앱을 맞추려고 쓴다.
 * 두 손가락 확대는 보이는 영역을 줄이지만 레이아웃은 그대로여야 하므로 배율(scale)을 곱해 되돌린다.
 * enabled가 false이거나 visualViewport가 없으면 null — 그때는 CSS(100dvh)를 그대로 쓴다
 */
export function useVisualViewportHeight(enabled: boolean): number | null {
  return useSyncExternalStore(
    enabled ? subscribeVisualViewport : subscribeNothing,
    enabled ? visualViewportHeight : nothing,
    nothing
  )
}

function visualViewportHeight(): number | null {
  const vv = window.visualViewport
  return vv ? Math.round(vv.height * vv.scale) : null
}

function subscribeVisualViewport(onChange: () => void): () => void {
  const vv = window.visualViewport
  if (!vv) return () => {}
  vv.addEventListener('resize', onChange)
  return () => vv.removeEventListener('resize', onChange)
}

const nothing = (): null => null
const subscribeNothing = (): (() => void) => () => {}

const NON_TEXT_INPUTS = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit'
])

/** 포커스를 받으면 가상 키보드가 올라오는 요소인지 */
export function isTextEntry(el: Element | null): boolean {
  if (!el) return false
  if (el instanceof HTMLTextAreaElement) return !el.readOnly
  if (el instanceof HTMLInputElement) return !el.readOnly && !NON_TEXT_INPUTS.has(el.type)
  return el instanceof HTMLElement && el.isContentEditable
}
