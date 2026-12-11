import type { DraggableSyntheticListeners } from '@dnd-kit/core'
import { GripVertical } from 'lucide-react'
import { cn } from '../lib/utils'
import { touchDragListeners } from '../lib/dnd-sensors'

/**
 * 손가락으로 순서를 바꾸는 손잡이. 터치가 주 입력인 화면에서만 보인다(마우스는 행 어디서든 끈다).
 * touch-action: none이라 여기서 민 손가락은 스크롤 대신 곧바로 끌기가 된다. 행의 나머지 부분은
 * 손가락 끌기를 받지 않으므로 목록을 스크롤하다 순서가 바뀌는 일이 없다.
 * 끌기 리스너가 없으면(검색 중·펼침 등 정렬을 막은 상태) 자리만 지키는 흐린 손잡이가 된다
 */
export function TouchDragHandle({
  listeners,
  disabled = false,
  className
}: {
  listeners: DraggableSyntheticListeners
  disabled?: boolean
  className?: string
}): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      data-no-tap=""
      data-touch-drag-handle=""
      className={cn(
        'hidden w-7 shrink-0 select-none place-items-center self-stretch text-faint pointer-coarse:grid',
        disabled ? 'opacity-30' : 'touch-none',
        className
      )}
      {...(disabled ? undefined : touchDragListeners(listeners))}
    >
      <GripVertical size={15} />
    </span>
  )
}
