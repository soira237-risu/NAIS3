import {
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type PointerSensorOptions,
  type SensorDescriptor,
  type SensorOptions
} from '@dnd-kit/core'
import type { PointerEvent as ReactPointerEvent } from 'react'

/** 터치로 끌려면 이만큼 누르고 있어야 한다 — 그 전에 손가락이 움직이면 스크롤로 본다 */
export const TOUCH_DRAG_DELAY_MS = 250
/** 누르고 있는 동안 이 정도 흔들림은 봐준다 */
export const TOUCH_DRAG_TOLERANCE_PX = 5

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
export class MouseOrPenSensor extends PointerSensor {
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
 * 끌어서 정렬하는 목록의 센서. 마우스·펜은 distance(px)만큼 움직이면 끌기 시작(원래 동작 그대로),
 * 터치는 길게 눌러야(TOUCH_DRAG_DELAY_MS) 시작해서 그냥 밀면 스크롤된다
 */
export function useDragSensors(distance: number): SensorDescriptor<SensorOptions>[] {
  return useSensors(
    useSensor(MouseOrPenSensor, { activationConstraint: { distance } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: TOUCH_DRAG_DELAY_MS, tolerance: TOUCH_DRAG_TOLERANCE_PX }
    })
  )
}
