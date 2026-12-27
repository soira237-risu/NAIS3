import { cn } from '../lib/utils'

/** NAI 웹 `MaxPurchasedPercent` — 추가 사용량 칸의 최대치 */
export const MAX_PURCHASED_PERCENT = 400

/** V5 게이지·추가 사용량 막대 한 칸 (타이틀 바 칩과 폰 폭 사용량 창 공용) */
export function UsageMeter({
  fill,
  className,
  barClassName
}: {
  fill: number
  className?: string
  barClassName: string
}): React.JSX.Element {
  // 빈 트랙(paper)은 칩 배경(surface-2)과 대비가 1.2:1뿐이라, 3:1이 보장된 faint 테두리로
  // 칸 경계를 그린다 — 추가 사용량 100%일 때 남은 칸도 보이도록
  return (
    <span
      aria-hidden
      className={cn(
        'h-1.5 overflow-hidden rounded-full bg-paper inset-ring inset-ring-faint',
        className
      )}
    >
      <span
        className={cn(
          'block h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none',
          barClassName
        )}
        style={{ width: `${Math.min(1, Math.max(0, fill)) * 100}%` }}
      />
    </span>
  )
}
