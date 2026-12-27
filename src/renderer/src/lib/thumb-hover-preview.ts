import { useState } from 'react'

/** 썸네일 호버 미리보기의 그림(base64 webp)과 화면 위치 */
export interface ThumbHoverPreview {
  src: string
  top: number
  left: number
}

/**
 * 썸네일 호버 미리보기 — 카드(cardSelector에 맞는 조상) 오른쪽 바깥에 고정 위치로 띄운다
 * (카드 내용을 가리지 않게, 오른쪽에 자리가 없으면 왼쪽). 캐릭터·레퍼런스 오버레이 공용
 */
export function useThumbHoverPreview(cardSelector: string): {
  preview: ThumbHoverPreview | null
  setPreview: (preview: ThumbHoverPreview | null) => void
  showPreview: (e: React.PointerEvent, src: string) => void
} {
  const [preview, setPreview] = useState<ThumbHoverPreview | null>(null)
  const showPreview = (e: React.PointerEvent, src: string): void => {
    // 터치의 탭도 pointerenter를 내지만 떠날 때가 없어 미리보기가 화면 구석에 남는다 — 마우스에서만
    if (e.pointerType !== 'mouse') return
    const card = (e.currentTarget as HTMLElement).closest(cardSelector)
    if (!card) return
    const rect = card.getBoundingClientRect()
    const size = 176
    const top = Math.max(
      8,
      Math.min(rect.top + rect.height / 2 - size / 2, window.innerHeight - size - 8)
    )
    const rightSpace = window.innerWidth - (rect.right + 10)
    const left =
      rightSpace >= size + 8
        ? rect.right + 10
        : Math.max(8, Math.min(rect.left - size - 10, window.innerWidth - size - 8))
    setPreview({ src, top, left })
  }
  return { preview, setPreview, showPreview }
}
