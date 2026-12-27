import {
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DraggableSyntheticListeners,
  type DragStartEvent,
  type PointerSensorOptions,
  type SensorDescriptor,
  type SensorOptions
} from '@dnd-kit/core'
import type { useSortable } from '@dnd-kit/sortable'
import { useMemo, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'

/** 터치로 끌려면 이만큼 누르고 있어야 한다 — 그 전에 손가락이 움직이면 스크롤로 본다 */
export const TOUCH_DRAG_DELAY_MS = 250
/** 누르고 있는 동안 이 정도 흔들림은 봐준다 */
const TOUCH_DRAG_TOLERANCE_PX = 5
/** 손잡이는 touch-action: none이라 스크롤과 다투지 않으므로 기다리지 않고 이만큼 밀면 끌린다 */
const TOUCH_HANDLE_DRAG_DISTANCE_PX = 3

/**
 * 손가락 끌기를 어떻게 시작하는가.
 * - longPress: 요소를 길게 눌러야 시작 (편집 모드처럼 일부러 켠 상태에서만 리스너를 붙인다)
 * - handle: 손잡이에서만 시작, 누르자마자 밀면 끌린다
 */
type TouchDragStart = 'longPress' | 'handle'

/** 원래 PointerSensor 활성 조건(주 포인터의 왼쪽 버튼)에 '터치가 아님'을 더한다 */
export function startsMouseDrag(
  event: Pick<PointerEvent, 'isPrimary' | 'button' | 'pointerType'>
): boolean {
  return event.isPrimary && event.button === 0 && event.pointerType !== 'touch'
}

/**
 * 마우스·펜은 원래처럼 PointerSensor(조금 움직이면 시작), 터치는 TouchSensor가 맡는다.
 * PointerSensor가 터치까지 받으면 목록을 스크롤하려고 미는 손가락이 곧바로 끌기가 된다
 */
class MouseOrPenSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: (
        { nativeEvent: event }: ReactPointerEvent,
        { onActivation }: PointerSensorOptions
      ): boolean => {
        if (!startsMouseDrag(event)) return false
        onActivation?.({ event })
        return true
      }
    }
  ]
}

/**
 * 끌어서 정렬하는 목록의 센서. 마우스·펜은 distance(px)만큼 움직이면 끌기 시작(원래 동작 그대로).
 * 터치는 touch에 따라 길게 누르기(TOUCH_DRAG_DELAY_MS) 또는 손잡이에서 바로 시작한다.
 * 어느 요소에서 손가락 끌기를 받을지는 touchDragListeners를 어디에 붙이느냐로 정한다
 */
export function useDragSensors(
  distance: number,
  touch: TouchDragStart = 'longPress'
): SensorDescriptor<SensorOptions>[] {
  // useSensor는 옵션 객체가 바뀔 때마다 새 센서를 만들고, 그러면 DndContext가 모든 끌 수 있는 항목(카드)을
  // 다시 그린다 — 옵션은 값이 바뀔 때만 새로 만든다
  const mouse = useMemo(() => ({ activationConstraint: { distance } }), [distance])
  const finger = useMemo(
    () => ({
      activationConstraint:
        touch === 'handle'
          ? { distance: TOUCH_HANDLE_DRAG_DISTANCE_PX }
          : { delay: TOUCH_DRAG_DELAY_MS, tolerance: TOUCH_DRAG_TOLERANCE_PX }
    }),
    [touch]
  )
  return useSensors(useSensor(MouseOrPenSensor, mouse), useSensor(TouchSensor, finger))
}

function pickListener(
  listeners: DraggableSyntheticListeners,
  eventName: 'onPointerDown' | 'onTouchStart'
): DraggableSyntheticListeners {
  const handler = listeners?.[eventName]
  return handler ? { [eventName]: handler } : undefined
}

/**
 * useSortable 리스너 중 마우스·펜 끌기만 남긴다. 이 리스너만 붙은 요소는 손가락으로 끌 수 없어서
 * 스크롤하거나 탭하던 손가락이 실수로 순서를 바꾸지 않는다
 */
export function mouseDragListeners(
  listeners: DraggableSyntheticListeners
): DraggableSyntheticListeners {
  return pickListener(listeners, 'onPointerDown')
}

/** useSortable 리스너 중 손가락 끌기만 남긴다 — 터치 손잡이에 붙인다 */
export function touchDragListeners(
  listeners: DraggableSyntheticListeners
): DraggableSyntheticListeners {
  return pickListener(listeners, 'onTouchStart')
}

/** 손가락 끌기가 시작되면 짧게 진동해 집혔다는 걸 알린다 (진동을 지원하는 폰에서만) */
export function signalTouchDragStart(event: Pick<DragStartEvent, 'activatorEvent'>): void {
  if (typeof TouchEvent === 'undefined' || !(event.activatorEvent instanceof TouchEvent)) return
  if (typeof navigator.vibrate === 'function') navigator.vibrate(10)
}

/**
 * 정렬 카드의 이동 스타일. draggingOpacity는 끌리는 원본의 불투명도 — 라이브러리는 0.35로 자리만
 * 남기고(커서는 DragOverlay 클론이 따라감), 씬 모드는 0으로 숨긴다(이동은 클론 담당, 프레임 저하 방지)
 */
export function sortableStyle(
  sortable: ReturnType<typeof useSortable>,
  draggingOpacity: number
): CSSProperties {
  const t = sortable.transform
  return {
    transform: t ? `translate3d(${Math.round(t.x)}px, ${Math.round(t.y)}px, 0)` : undefined,
    transition: sortable.transition,
    opacity: sortable.isDragging ? draggingOpacity : undefined
  }
}
