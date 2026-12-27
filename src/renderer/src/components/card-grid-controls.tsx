import { RectangleHorizontal, RectangleVertical, Square } from 'lucide-react'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import type { CardOrientation } from '../stores/grid-selection'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

/** 라이브러리·씬 툴바의 아이콘 버튼 (툴팁 = 접근 이름) */
export function IconBtn({
  icon,
  tip,
  active,
  onClick
}: {
  icon: React.ReactNode
  tip: string
  active?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          onClick={onClick}
          aria-label={tip}
          aria-pressed={active === undefined ? undefined : active}
          className={cn(
            'grid size-8 place-items-center rounded-md transition-colors max-md:size-10',
            active ? 'bg-accent text-on-accent' : 'text-muted hover:bg-surface-2 hover:text-ink'
          )}
        >
          {icon}
        </button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

/** 카드 비율 버튼 — 누를 때마다 세로 → 가로 → 정사각 순환 */
export function CardOrientationButton({
  orientation,
  onChange
}: {
  orientation: CardOrientation
  onChange: (next: CardOrientation) => void
}): React.JSX.Element {
  const t = useT()
  return (
    <IconBtn
      icon={
        orientation === 'portrait' ? (
          <RectangleVertical size={16} />
        ) : orientation === 'landscape' ? (
          <RectangleHorizontal size={16} />
        ) : (
          <Square size={16} />
        )
      }
      tip={
        orientation === 'portrait'
          ? t('ui.portraitCardsClickLandscape')
          : orientation === 'landscape'
            ? t('ui.landscapeCardsClickSquare')
            : t('ui.squareCardsClickPortrait')
      }
      onClick={() =>
        onChange(
          orientation === 'portrait'
            ? 'landscape'
            : orientation === 'landscape'
              ? 'square'
              : 'portrait'
        )
      }
    />
  )
}

/**
 * 열 수 (2~5) 고르기. 라이브러리와 씬 모드의 숫자 크기·색이 조금 달라 tone으로 고른다
 * (library: 11.5px·faint, scene: 12px·muted)
 */
export function ColumnCountGroup({
  columns,
  onChange,
  tone
}: {
  columns: number
  onChange: (n: number) => void
  tone: 'library' | 'scene'
}): React.JSX.Element {
  const t = useT()
  return (
    <div
      role="group"
      aria-label={t('ui.cardColumns')}
      className="flex items-center gap-0.5 rounded-md bg-surface-2 p-0.5 max-md:hidden"
    >
      {[2, 3, 4, 5].map((n) => (
        <button
          key={n}
          onClick={() => onChange(n)}
          aria-label={t('ui.columnCount', n)}
          aria-pressed={columns === n}
          className={cn(
            tone === 'library'
              ? 'grid size-6 place-items-center rounded text-[11.5px] font-medium transition-colors'
              : 'grid h-6 w-6 place-items-center rounded text-[12px] font-medium transition-colors',
            columns === n
              ? 'bg-paper text-ink shadow-sm'
              : tone === 'library'
                ? 'text-faint hover:text-ink'
                : 'text-muted hover:text-ink'
          )}
        >
          {n}
        </button>
      ))}
    </div>
  )
}
