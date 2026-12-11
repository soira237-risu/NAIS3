/**
 * 손가락 탭으로 생긴 click인지 가린다.
 *
 * `@media (hover: none)`만으로는 터치 기기를 다 가릴 수 없다 — 일부 폰·태블릿은 hover가 있다고 알려,
 * 호버 때만 보이는 버튼이 보이지 않는 채(opacity 0) 손가락 탭을 받는다. 그래서 확인 없이 동작하는
 * 호버 버튼은 CSS로 숨기는 것과 별개로, 손가락 탭이면 동작하지 않게 이 함수로 한 번 더 막는다.
 *
 * click이 PointerEvent라 `pointerType`을 주는 브라우저는 그 값을 쓰고, 주지 않는 브라우저(예전 Safari·Firefox)는
 * 바로 앞 pointerdown의 값을 쓴다. 키보드·프로그램이 만든 click(`detail` 0)은 터치로 보지 않는다.
 */
let lastPointerType = ''

if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    (event) => {
      lastPointerType = event.pointerType
    },
    { capture: true, passive: true }
  )
}

export function isTouchClick(event: { nativeEvent: Event }): boolean {
  const native = event.nativeEvent as MouseEvent & { pointerType?: string }
  if (native.detail === 0) return false
  return (native.pointerType || lastPointerType) === 'touch'
}
