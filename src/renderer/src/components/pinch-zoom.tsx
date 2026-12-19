import { useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  clampPan,
  doubleTapTarget,
  FIT,
  fittedSize,
  isDoubleTap,
  originalScale,
  pinch,
  swipeDirection,
  type Point,
  type Size,
  type Tap,
  type ZoomState
} from '../lib/pinch-zoom'
import { cn } from '../lib/utils'

/** 탭으로 보는 손가락 움직임의 한계(px) — 이보다 움직이면 끌기 */
const TAP_SLOP = 10

interface Gesture {
  kind: 'pan' | 'pinch'
  start: ZoomState
  /** pan: 손가락 시작점, pinch: 두 손가락 시작점 */
  points: Point[]
  time: number
  moved: boolean
  /** 두 손가락 확대 뒤 남은 손가락 — 놓아도 쓸기·탭으로 보지 않는다 */
  afterPinch?: boolean
}

/**
 * 폰 폭에서 이미지를 두 손가락으로 확대·축소하고, 확대된 상태에서는 한 손가락으로 옮긴다. 두 번 탭하면
 * 맞춤 ↔ 원본 크기. 이 상자에는 touch-action: none을 걸어 브라우저의 페이지 확대·스크롤과 다투지 않는다
 * (상자 밖에서는 브라우저 확대가 그대로 된다). 맞춤 상태에서 옆으로 쓸면 onSwipe(1: 다음, -1: 이전).
 * 길게 누르기(컨텍스트 메뉴)는 손가락이 움직이지 않으므로 그대로 동작한다.
 * enabled가 false이면 children을 감싸지 않고 그대로 그린다 — 넓은 화면의 DOM·동작은 바뀌지 않는다.
 * resetKey가 바뀌면(다른 이미지) 맞춤으로 돌아간다.
 */
export function PinchZoom({
  enabled,
  resetKey,
  onSwipe,
  className,
  children
}: {
  enabled: boolean
  resetKey: string
  onSwipe?: (direction: 1 | -1) => void
  className?: string
  children: React.ReactNode
}): React.JSX.Element {
  if (!enabled) return <>{children}</>
  return (
    <PinchZoomSurface key={resetKey} onSwipe={onSwipe} className={className}>
      {children}
    </PinchZoomSurface>
  )
}

function PinchZoomSurface({
  onSwipe,
  className,
  children
}: {
  onSwipe?: (direction: 1 | -1) => void
  className?: string
  children: React.ReactNode
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [zoom, setZoomState] = useState<ZoomState>(FIT)
  const [animated, setAnimated] = useState(false)
  const reduced = useReducedMotion()
  const current = useRef<ZoomState>(FIT)
  const pointers = useRef(new Map<number, Point>())
  const gesture = useRef<Gesture | null>(null)
  const lastTap = useRef<Tap | null>(null)

  // 끌기·두 손가락 확대로 판정된 손가락 움직임은 이 상자가 다 처리했다고 브라우저에 알린다(touchmove 소비).
  // touch-action: none만으로는 부족하다 — Chrome은 손을 뗄 때 화면에 안 보이는 관성 스크롤(fling)을 잠시
  // 돌리고, 그동안 누른 다음 탭을 '관성 멈추기'로 보고 click 없이 삼킨다(라이트박스에서 옆으로 넘긴 직후
  // 닫기·이전·다음 버튼의 첫 탭이 무시되던 원인). 움직이지 않는 탭·길게 누르기(메뉴)는 소비하지 않는다.
  // React의 onTouchMove는 passive라 preventDefault가 듣지 않아 네이티브 리스너로 붙인다
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onTouchMove = (e: TouchEvent): void => {
      if (e.cancelable && gesture.current?.moved) e.preventDefault()
    }
    el.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => el.removeEventListener('touchmove', onTouchMove)
  }, [])

  const setZoom = (next: ZoomState, animate = false): void => {
    current.current = next
    setAnimated(animate)
    setZoomState(next)
  }

  /** 상자 가운데 기준 좌표 */
  const local = (e: ReactPointerEvent): Point => {
    const r = ref.current!.getBoundingClientRect()
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }
  }

  /** 상자 크기와 그 안에 맞춘 그림 크기 */
  const sizes = (): { box: Size; content: Size; natural: Size } => {
    const el = ref.current!
    const box = { width: el.clientWidth || 1, height: el.clientHeight || 1 }
    const img = el.querySelector('img')
    const natural =
      img && img.naturalWidth > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : box
    return { box, content: fittedSize(natural, box), natural }
  }

  const settle = (state: ZoomState, animate = false): void => {
    const { box, content } = sizes()
    setZoom(clampPan(state, content, box), animate)
  }

  const startGesture = (time: number): void => {
    const points = [...pointers.current.values()]
    gesture.current =
      points.length >= 2
        ? { kind: 'pinch', start: current.current, points: points.slice(0, 2), time, moved: true }
        : points.length === 1
          ? { kind: 'pan', start: current.current, points, time, moved: false }
          : null
  }

  const onPointerDown = (e: ReactPointerEvent): void => {
    if (e.pointerType === 'mouse') return
    pointers.current.set(e.pointerId, local(e))
    startGesture(e.timeStamp)
  }

  const onPointerMove = (e: ReactPointerEvent): void => {
    if (!pointers.current.has(e.pointerId)) return
    pointers.current.set(e.pointerId, local(e))
    const g = gesture.current
    if (!g) return
    const now = [...pointers.current.values()]
    if (g.kind === 'pinch' && now.length >= 2) {
      setZoom(pinch(g.start, g.points[0], g.points[1], now[0], now[1]))
      return
    }
    if (g.kind !== 'pan') return
    const dx = now[0].x - g.points[0].x
    const dy = now[0].y - g.points[0].y
    if (!g.moved && Math.hypot(dx, dy) > TAP_SLOP) g.moved = true
    if (g.moved && g.start.scale > 1) {
      const { box, content } = sizes()
      setZoom(clampPan({ ...g.start, x: g.start.x + dx, y: g.start.y + dy }, content, box))
    }
  }

  const onPointerEnd = (e: ReactPointerEvent): void => {
    const point = pointers.current.get(e.pointerId)
    if (!point) return
    pointers.current.delete(e.pointerId)
    const g = gesture.current
    if (g?.kind === 'pinch') {
      settle(current.current)
      // 한 손가락이 남으면 거기서 이어서 옮긴다. 손을 다 떼면 끝 — 손가락을 떼는 것은 탭이 아니다
      startGesture(e.timeStamp)
      if (gesture.current) Object.assign(gesture.current, { moved: true, afterPinch: true })
      lastTap.current = null
      return
    }
    gesture.current = null
    if (!g || e.type === 'pointercancel') return
    const dx = point.x - g.points[0].x
    const dy = point.y - g.points[0].y
    if (g.moved) {
      lastTap.current = null
      if (!g.afterPinch && g.start.scale <= 1 && onSwipe) {
        const dir = swipeDirection(dx, dy, e.timeStamp - g.time)
        if (dir !== 0) onSwipe(dir)
      }
      return
    }
    const tap = { time: e.timeStamp, x: point.x, y: point.y }
    if (isDoubleTap(lastTap.current, tap)) {
      lastTap.current = null
      const { box, natural } = sizes()
      settle(doubleTapTarget(current.current, point, originalScale(natural, box)), !reduced)
      return
    }
    lastTap.current = tap
  }

  return (
    <div
      ref={ref}
      data-pinch-zoom=""
      className={cn('relative h-full w-full touch-none overflow-hidden', className)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      // 감싼 화면(라이트박스)의 '바깥 누르면 닫기'로 새지 않게
      onClick={(e) => e.stopPropagation()}
    >
      <div
        className="h-full w-full will-change-transform"
        style={{
          transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})`,
          transformOrigin: 'center center',
          transition: animated ? 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)' : undefined
        }}
      >
        {children}
      </div>
    </div>
  )
}
