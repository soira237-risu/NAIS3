import { Loader2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useCompactLayout } from '../lib/compact'
import { useT } from '../lib/i18n'
import { PinchZoom } from './pinch-zoom'

/**
 * 바이브·캐릭터 레퍼런스 이미지를 크게 보는 뷰어. 목록의 썸네일은 192px 정사각으로 잘라 둔 것이라
 * 원본 구도를 알 수 없어, 메인에서 원본을 줄인 미리보기(`vibes:image`·`crefs:image`)를 받아 보인다.
 * 받는 동안과 원본이 없을 때(인코딩 전용 바이브, 브라우저 작업 공간)는 썸네일을 그대로 보인다.
 * source가 없으면(캐릭터 카드 — 192px 썸네일만 저장한다) 썸네일만 크게 보인다.
 * 폰 폭에서는 두 손가락 확대·두 번 탭 확대(PinchZoom). Esc·배경 누르기·닫기 버튼으로 닫는다.
 */
export function RefImageViewer({
  source,
  thumbnail,
  name,
  returnFocus,
  onClose
}: {
  /** 원본 미리보기를 받아올 항목. 없으면 썸네일만 보인다 */
  source?: { kind: 'vibe' | 'charref'; id: number }
  /** 목록 썸네일 (base64 webp) */
  thumbnail: string
  name: string
  /**
   * 닫을 때 포커스를 돌려줄 요소(연 버튼). iOS Safari는 버튼을 눌러도 포커스를 주지 않아
   * 열 때의 activeElement만으로는 돌아갈 곳을 알 수 없다
   */
  returnFocus?: HTMLElement | null
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  const compact = useCompactLayout()
  const [image, setImage] = useState<string | null>(null)
  const [loading, setLoading] = useState(source !== undefined)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    // 항목마다 key로 새로 그리므로(ref-overlay) 처음 상태에서 시작한다
    if (!source) return
    const { kind, id } = source
    let cancelled = false
    window.nais
      .invoke(kind === 'vibe' ? 'vibes:image' : 'crefs:image', { id })
      .then((result) => {
        if (!cancelled) setImage(result.image)
      })
      .catch(() => {
        // 미리보기를 못 받으면 썸네일로 남는다
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // source는 열 때 한 번만 본다 — 같은 항목이면 key가 같아 다시 그리지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.kind, source?.id])

  // 열면 닫기 버튼으로 포커스를 옮기고, 닫으면 연 버튼(없으면 열기 전 자리)으로 돌려준다
  const returnTo = useRef(returnFocus)
  useEffect(() => {
    const previous = returnTo.current ?? document.activeElement
    closeRef.current?.focus({ preventScroll: true })
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true })
      }
    }
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const src = `data:image/webp;base64,${image ?? thumbnail}`

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={name || t('ui.viewReferenceImage')}
      data-ref-image-viewer
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm"
      onClick={onClose}
    >
      <button
        ref={closeRef}
        type="button"
        className="absolute right-4 top-4 grid size-10 place-items-center rounded-full bg-white/10 text-white hover:bg-white/20 max-md:right-[calc(env(safe-area-inset-right)+0.75rem)] max-md:top-[calc(env(safe-area-inset-top)+0.75rem)] max-md:z-10"
        aria-label={t('ui.close')}
        onClick={onClose}
      >
        <X size={20} />
      </button>
      <PinchZoom
        enabled={compact}
        resetKey={image ? 'preview' : 'thumbnail'}
        className="absolute inset-0"
      >
        <img
          src={src}
          className="max-h-[92vh] max-w-[92vw] rounded-lg object-contain shadow-2xl max-md:h-full max-md:max-h-none max-md:w-full max-md:max-w-none max-md:rounded-none max-md:shadow-none"
          onClick={(event) => event.stopPropagation()}
          draggable={false}
          alt={name}
        />
      </PinchZoom>
      {(loading || name) && (
        <span className="absolute bottom-4 left-1/2 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-[12px] text-white max-md:bottom-[calc(env(safe-area-inset-bottom)+1rem)] max-md:z-10">
          {loading && (
            <Loader2
              size={13}
              className="shrink-0 motion-safe:animate-spin"
              aria-label={t('ui.loading')}
            />
          )}
          {name && <span className="truncate">{name}</span>}
        </span>
      )}
    </div>,
    document.body
  )
}
