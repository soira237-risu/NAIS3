import { useEffect, useState } from 'react'
import { isTextEntry } from './compact'

/**
 * 가상 키보드로 볼 최소 높이 변화(px). 폰 브라우저의 주소창이 접혔다 펴지는 변화(60px 안팎)보다 크고
 * 가장 낮은 가상 키보드(200px 안팎)보다 작다
 */
export const SOFT_KEYBOARD_MIN_HEIGHT = 120

export interface ViewportSample {
  width: number
  /** 보이는 영역의 높이 */
  height: number
  /** 터치 기기에서 글 입력칸에 포커스가 있는지 */
  typing: boolean
}

/**
 * 가상 키보드가 올라와 있는지 판정한다. 같은 폭에서 본 가장 큰 높이를 기준으로, 글 입력칸에 포커스가
 * 있고 보이는 높이가 그보다 충분히 줄었으면 열린 것이다.
 * 포커스만으로는 알 수 없다 — Android에서 뒤로가기로 키보드를 내리면 포커스는 입력칸에 그대로 남는다.
 * 폭이 바뀌면(회전) 기준을 새로 잡는다
 */
export function createSoftKeyboardTracker(): (sample: ViewportSample) => boolean {
  let width = -1
  let tallest = 0
  return ({ width: nextWidth, height, typing }) => {
    if (nextWidth !== width) {
      width = nextWidth
      tallest = height
    } else if (height > tallest) {
      tallest = height
    }
    return typing && tallest - height >= SOFT_KEYBOARD_MIN_HEIGHT
  }
}

/** 가상 키보드가 열리고 닫힐 때 onChange를 부른다. 해제 함수를 돌려준다 */
export function watchSoftKeyboard(onChange: (open: boolean) => void): () => void {
  const coarse = window.matchMedia('(pointer: coarse)')
  const vv = window.visualViewport
  const track = createSoftKeyboardTracker()
  let frame = 0
  let open = false
  const sample = (): void => {
    const next = track({
      width: window.innerWidth,
      // 키보드는 Android에서는 창 높이를, iOS에서는 보이는 영역(visualViewport)만 줄인다 — 둘 다 여기에 잡힌다
      height: vv ? Math.round(vv.height * vv.scale) : window.innerHeight,
      typing: coarse.matches && isTextEntry(document.activeElement)
    })
    if (next === open) return
    open = next
    onChange(open)
  }
  // focusout 직후엔 activeElement가 잠시 body라, 포커스가 옮겨 간 뒤에 판정한다
  const later = (): void => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(sample)
  }
  sample()
  document.addEventListener('focusin', later)
  document.addEventListener('focusout', later)
  vv?.addEventListener('resize', later)
  window.addEventListener('resize', later)
  return () => {
    cancelAnimationFrame(frame)
    document.removeEventListener('focusin', later)
    document.removeEventListener('focusout', later)
    vv?.removeEventListener('resize', later)
    window.removeEventListener('resize', later)
  }
}

/**
 * 가상 키보드가 올라와 있으면 true. 그동안 <html data-soft-keyboard>를 달아, CSS가 글을 쓰는 칸만
 * 남기고 나머지를 접을 수 있게 한다 (assets/main.css). 폰 폭 셸이 쓴다
 */
export function useSoftKeyboard(): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const root = document.documentElement
    const off = watchSoftKeyboard((next) => {
      root.toggleAttribute('data-soft-keyboard', next)
      setOpen(next)
    })
    return () => {
      off()
      root.removeAttribute('data-soft-keyboard')
    }
  }, [])
  return open
}
