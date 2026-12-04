/** 화면에 실제로 보이는 영역 (fixed 좌표 기준) */
export interface ViewportBox {
  left: number
  top: number
  width: number
  height: number
}

/**
 * 지금 보이는 영역. 폰에서 가상 키보드가 올라오면(iOS) 레이아웃 뷰포트는 그대로이고 보이는 영역
 * (visualViewport)만 줄어든다 — 팝업을 그 안에 두어야 키보드 뒤로 숨지 않는다.
 * 확대하지 않은 데스크톱에서는 window.innerWidth/innerHeight와 같다
 */
export function visibleViewport(): ViewportBox {
  const vv = window.visualViewport
  if (vv) return { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
}

/** 자동완성 팝업의 최대 폭 (Tailwind max-w-72) */
export const SUGGESTION_POPUP_WIDTH = 288
const MARGIN = 8

/**
 * 커서 아래(자리가 없으면 위)에 띄울 자동완성 팝업 좌표.
 * caret은 커서 위치(뷰포트 좌표), estimatedHeight는 팝업 예상 높이.
 * 넓은 화면에서는 예전 계산(왼쪽 8px ~ 오른쪽 끝-288px 사이)과 같고, 288px이 안 들어가는 좁은 화면에서는
 * 왼쪽에 붙이고 폭을 화면에 맞춰 줄인다(maxWidth)
 */
export function placeSuggestionPopup(
  caret: { left: number; top: number; height: number },
  estimatedHeight: number,
  viewport: ViewportBox
): { left: number; top: number; maxWidth: number } {
  const right = viewport.left + viewport.width
  const bottom = viewport.top + viewport.height
  const left = Math.max(
    viewport.left + MARGIN,
    Math.min(caret.left, right - SUGGESTION_POPUP_WIDTH)
  )
  let top = caret.top + caret.height + 4
  if (top + estimatedHeight > bottom - MARGIN) {
    top = caret.top - estimatedHeight - 4
  }
  // 위로도 자리가 없으면(키보드로 보이는 영역이 아주 낮을 때) 보이는 영역 맨 위에 붙인다
  top = Math.max(viewport.top + MARGIN, top)
  const maxWidth = Math.min(SUGGESTION_POPUP_WIDTH, viewport.width - MARGIN * 2)
  return { left, top, maxWidth }
}
