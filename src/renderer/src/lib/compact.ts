import { useSyncExternalStore } from 'react'
import { isAndroid, isCompact, subscribeCompact } from './platform'

/**
 * 폰 폭 판정 — Tailwind 기본 분기 `md`(48rem = 768px)와 같은 경계다.
 * Electron 창은 최소 폭이 1080px이라 보통 여기에 들지 않는다.
 */
export const COMPACT_QUERY = '(width < 48rem)'

/**
 * 태블릿 폭 — 3단 배치가 들어가는 최소 폭(Electron 창의 minWidth 1080px)보다 좁다. 웹에서만 본다:
 * Electron은 화면 배율을 키우면 CSS 폭이 줄어드는데, 창 단추가 있는 타이틀 바를 없애면 안 된다.
 */
export const TABLET_QUERY = '(width < 67.5rem)'

/** 폰 화면 하나, 태블릿은 프롬프트 옆에 폰 화면 하나, 나머지는 3단 배치 */
type LayoutKind = 'phone' | 'tablet' | 'wide'

function media(query: string): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query)
    : null
}

function layoutKind(): LayoutKind {
  // 안드로이드 앱의 셸은 업스트림 기준(lib/platform)으로 갈린다 — 안쪽 화면도 같은 순간에 폰 모양이 되게 따른다
  if (isAndroid) return isCompact() ? 'phone' : 'wide'
  if (media(COMPACT_QUERY)?.matches) return 'phone'
  return isWebRuntime() && media(TABLET_QUERY)?.matches ? 'tablet' : 'wide'
}

/** 작은 화면용 모양(큰 터치 영역, 한 줄 목록, 꽉 찬 대화상자)을 쓰는 폭인지 — 폰과 태블릿 */
export function isCompactViewport(): boolean {
  return layoutKind() !== 'wide'
}

export function isTabletViewport(): boolean {
  return layoutKind() === 'tablet'
}

function subscribe(onChange: () => void): () => void {
  if (isAndroid) return subscribeCompact(onChange)
  const queries = [media(COMPACT_QUERY), media(TABLET_QUERY)]
  for (const query of queries) query?.addEventListener('change', onChange)
  return () => {
    for (const query of queries) query?.removeEventListener('change', onChange)
  }
}

/**
 * <html data-compact>를 폭에 맞춘다. CSS의 `max-md:`와 보정 규칙(assets/main.css)이 미디어 질의 대신 이
 * 표시를 봐서, 같은 순간에 JS와 함께 바뀌고 태블릿도 폰과 같은 모양을 쓴다. 첫 렌더 전에 부른다
 */
export function watchCompactLayout(): () => void {
  const apply = (): void => {
    document.documentElement.toggleAttribute('data-compact', isCompactViewport())
  }
  apply()
  return subscribe(apply)
}

/** 폰·태블릿 폭이면 true. 창 크기·회전이 바뀌면 다시 그린다 */
export function useCompactLayout(): boolean {
  return useSyncExternalStore(subscribe, isCompactViewport, () => false)
}

/** 태블릿 폭이면 true — 프롬프트 패널을 늘 보이는 채로 폰 화면을 옆에 둔다 (components/tablet-shell) */
export function useTabletLayout(): boolean {
  return useSyncExternalStore(subscribe, isTabletViewport, () => false)
}

/**
 * Electron이 아닌 실행 환경(브라우저 개발 모드, 서버 모드)인지.
 * preload가 주는 Electron API에는 `runtime`이 없고, 그 밖의 구현은 'browser'·'server' 같은 값을 단다.
 * 파일 탐색기 열기·저장 폴더 선택·웹 탭(<webview>)·자동 업데이트처럼 Electron 창에서만 되는 기능은
 * 이 값이 true일 때 숨긴다 — 브라우저·서버 실행에서는 메인 프로세스가 열 창이 없어 눌러도 아무 일이 없다.
 */
export function isWebRuntime(): boolean {
  return typeof window !== 'undefined' && window.nais?.runtime !== undefined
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

/** 보이는 영역 높이 (CSS px, 핀치 확대 반영). visualViewport가 없으면 null */
export function visualViewportHeight(): number | null {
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
