import { Search, X } from 'lucide-react'
import { useT } from '../lib/i18n'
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
