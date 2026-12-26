import { Copy, Search, Trash2, X, type LucideIcon } from 'lucide-react'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import { Button } from './ui/button'
import { Input } from './ui/input'

/** 캐릭터·조각·레퍼런스 오버레이 머리의 닫기(X) 버튼 */
export function OverlayCloseButton({
  onClose,
  className = 'h-7 w-7',
  ...props
}: { onClose: () => void } & Omit<
  React.ComponentProps<typeof Button>,
  'onClick'
>): React.JSX.Element {
  const t = useT()
  return (
    <Button
      size="icon"
      variant="ghost"
      className={className}
      title={t('ui.close')}
      onClick={onClose}
      {...props}
    >
      <X size={15} />
    </Button>
  )
}

/** 오버레이 목록 검색칸 */
export function OverlaySearch({
  value,
  placeholder,
  onChange
}: {
  value: string
  placeholder: string
  onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      <div className="relative flex-1">
        <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-faint" />
        <Input
          className="pl-7"
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    </div>
  )
}

/** 선택 모드 카드 머리의 체크 표시 */
export function OverlayCheckMark({ checked }: { checked: boolean }): React.JSX.Element {
  return (
    <span
      className={cn(
        'grid size-4 shrink-0 place-items-center rounded border-2',
        checked ? 'border-accent bg-accent text-on-accent' : 'border-line'
      )}
    >
      {checked && <span className="text-[9px] leading-none">✓</span>}
    </span>
  )
}

/** 편집 모드 일괄 작업 바 — 선택 수 · 전체 · 비우기 | 복제 · (오버레이별 작업 action) · 삭제 */
export function OverlayBulkBar(props: {
  count: number
  onSelectAll: () => void
  onClear: () => void
  onDuplicate: () => void
  action: { icon: LucideIcon; label: string; onClick: () => void }
  onDelete: () => void
}): React.JSX.Element {
  const t = useT()
  const { count, action } = props
  const button = (
    Icon: LucideIcon,
    label: string,
    onClick: () => void,
    className = 'gap-1'
  ): React.JSX.Element => (
    <Button
      size="sm"
      variant="ghost"
      className={className}
      disabled={count === 0}
      onClick={onClick}
    >
      <Icon size={12} /> {label}
    </Button>
  )
  return (
    <div className="flex flex-wrap items-center gap-1 border-b border-line pb-2 text-[12px]">
      <span className="text-muted">{t('ui.valueItems', count)}</span>
      <Button size="sm" variant="ghost" onClick={props.onSelectAll}>
        {t('ui.all')}
      </Button>
      <Button size="sm" variant="ghost" disabled={count === 0} onClick={props.onClear}>
        {t('ui.clear')}
      </Button>
      <div className="flex-1" />
      {button(Copy, t('ui.duplicate'), props.onDuplicate)}
      {button(action.icon, action.label, action.onClick)}
      {button(
        Trash2,
        t('ui.delete'),
        props.onDelete,
        'gap-1 text-danger-ink hover:text-danger-ink'
      )}
    </div>
  )
}
