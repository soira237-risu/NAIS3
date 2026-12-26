import type { Point } from './mask-geometry'

/**
 * 손가락으로 이미지 확대·이동(폰 폭 결과 미리보기·라이트박스)의 계산. 좌표는 모두 보는 상자의 가운데를
 * 원점으로 한 px. 화면에는 `translate(x, y) scale(scale)`(기준점 가운데)로 그린다 — 상자 안의 점 p는
 * 화면에서 (x, y) + scale·p에 놓인다.
 */
export type { Point }

export interface ZoomState {
  scale: number
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export const FIT: ZoomState = { scale: 1, x: 0, y: 0 }
export const MAX_ZOOM = 8
/** 원본 크기가 맞춤과 거의 같을 때(작은 이미지) 두 번 탭으로 가는 배율 */
export const DOUBLE_TAP_FALLBACK_ZOOM = 2.5

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y)

/** 화면의 점 at을 붙잡은 채 배율을 next로 — 그 점 아래의 그림이 손가락 밑에 남는다 */
export function zoomAt(state: ZoomState, at: Point, next: number): ZoomState {
  const scale = clamp(next, 1, MAX_ZOOM)
  const px = (at.x - state.x) / state.scale
  const py = (at.y - state.y) / state.scale
  return { scale, x: at.x - scale * px, y: at.y - scale * py }
}

/**
 * 두 손가락: 시작할 때의 상태·손가락 위치(a0, b0)와 지금 위치(a1, b1)로 새 상태.
 * 손가락 사이 거리 비율만큼 확대하고, 시작할 때 두 손가락 가운데 아래 있던 그림이 지금 가운데로 따라온다
 */
export function pinch(start: ZoomState, a0: Point, b0: Point, a1: Point, b1: Point): ZoomState {
  const d0 = dist(a0, b0)
  const ratio = d0 > 0 ? dist(a1, b1) / d0 : 1
  const scale = clamp(start.scale * ratio, 1, MAX_ZOOM)
  const m0 = mid(a0, b0)
  const m1 = mid(a1, b1)
  const px = (m0.x - start.x) / start.scale
  const py = (m0.y - start.y) / start.scale
  return { scale, x: m1.x - scale * px, y: m1.y - scale * py }
}

/** object-contain으로 상자에 맞춘 그림 크기 */
export function fittedSize(natural: Size, box: Size): Size {
  if (natural.width <= 0 || natural.height <= 0) return box
  const f = Math.min(box.width / natural.width, box.height / natural.height)
  return { width: natural.width * f, height: natural.height * f }
}

/**
 * 그림이 상자 밖으로 날아가지 않게 이동을 묶는다. 확대된 그림이 상자보다 크면 가장자리까지만,
 * 작으면 가운데에 둔다. 배율 1이면 맞춤 상태(FIT)
 */
export function clampPan(state: ZoomState, content: Size, box: Size): ZoomState {
  const scale = clamp(state.scale, 1, MAX_ZOOM)
  if (scale <= 1.001) return FIT
  const maxX = Math.max(0, (content.width * scale - box.width) / 2)
  const maxY = Math.max(0, (content.height * scale - box.height) / 2)
  return { scale, x: clamp(state.x, -maxX, maxX), y: clamp(state.y, -maxY, maxY) }
}

/** 원본 화소 1:1이 되는 배율 (맞춤보다 작거나 거의 같으면 대신 DOUBLE_TAP_FALLBACK_ZOOM) */
export function originalScale(natural: Size, box: Size): number {
  const fitted = fittedSize(natural, box)
  const s = fitted.width > 0 ? natural.width / fitted.width : 1
  return s > 1.2 ? Math.min(MAX_ZOOM, s) : DOUBLE_TAP_FALLBACK_ZOOM
}

/** 두 번 탭: 확대돼 있으면 맞춤으로, 맞춤이면 탭한 곳을 중심으로 원본 크기로 */
export function doubleTapTarget(state: ZoomState, at: Point, original: number): ZoomState {
  return state.scale > 1.01 ? FIT : zoomAt(FIT, at, original)
}

export interface Tap {
  time: number
  x: number
  y: number
}

/** 앞의 탭과 이번 탭이 두 번 탭인지 (300ms 안, 30px 안) */
export function isDoubleTap(previous: Tap | null, current: Tap): boolean {
  return (
    previous !== null &&
    current.time - previous.time <= 300 &&
    Math.hypot(current.x - previous.x, current.y - previous.y) <= 30
  )
}

/**
 * 맞춤 상태에서 한 손가락으로 옆으로 쓸었는지: 왼쪽으로 쓸면 1(다음), 오른쪽이면 -1(이전), 아니면 0.
 * 60px 이상, 세로보다 가로로 두 배 넘게, 0.6초 안
 */
export function swipeDirection(dx: number, dy: number, ms: number): -1 | 0 | 1 {
  if (ms > 600 || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2) return 0
  return dx < 0 ? 1 : -1
}
