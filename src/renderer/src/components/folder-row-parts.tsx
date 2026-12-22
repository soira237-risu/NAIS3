import { Ellipsis, Pencil, Plus, Trash2, X } from 'lucide-react'
import { Fragment } from 'react'
import { FOLDER_COLORS, type ListFolder } from '@shared/types'
import { useT } from '../lib/i18n'
import { cn } from '../lib/utils'
import { Button } from './ui/button'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'

/**
 * 폴더 이름과 항목 수. 폰·태블릿은 이름을 자르지 않고 줄을 바꿔 다 보인다 — "게임/작품/작품"처럼 길게
 * 이은 이름이 많아 "/" 뒤에서 먼저 나눈다. 넓은 화면은 한 줄로 두고, 넘치면 마우스를 올려 읽는다.
 * 항목 수는 잘리는 글 밖에 있어 이름이 길어도 늘 보인다
 */
export function FolderName({ name, count }: { name: string; count: number }): React.JSX.Element {
  return (
    <>
      <span
        className="truncate max-md:whitespace-normal max-md:break-keep max-md:wrap-anywhere"
        title={name}
      >
        {name.split('/').map((part, idx) => (
          <Fragment key={idx}>
            {idx > 0 && (
              <>
                {/* wbr는 white-space: nowrap에서도 줄을 바꾸므로 한 줄로 두는 넓은 화면에서는 없앤다 */}
                /<wbr className="hidden max-md:inline" />
              </>
            )}
            {part}
          </Fragment>
        ))}
      </span>
      <span className="ml-1.5 shrink-0 font-mono text-[10.5px] font-normal text-faint">
        {count}
      </span>
    </>
  )
}

function MenuItem({
  icon,
  label,
  onClick,
  className
}: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  className?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent/40 max-md:min-h-10',
        className
      )}
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  )
}

/**
 * 폴더 줄의 ⋯ 메뉴 — 단추를 줄에 늘어놓으면 이름이 들어갈 폭이 남지 않아 여기로 모았다.
 * "추가"는 넓은 화면에서는 줄에 따로 있으므로 폰·태블릿에서만 넣는다
 */
export function FolderRowMenu({
  folder,
  open,
  onOpenChange,
  onAdd,
  onRename,
  onColor,
  onRemove
}: {
  folder: ListFolder
  open: boolean
  onOpenChange: (open: boolean) => void
  onAdd: () => void
  onRename: () => void
  onColor: (color: string | null) => void
  onRemove: () => void
}): React.JSX.Element {
  const t = useT()
  const pick = (action: () => void) => () => {
    onOpenChange(false)
    action()
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 w-7 p-0 max-md:size-10"
          aria-label={t('ui.namedMenu', folder.name)}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Ellipsis size={15} />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-max p-1"
        aria-label={t('ui.namedMenu', folder.name)}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <MenuItem
          icon={<Plus size={13} />}
          label={t('ui.addToThisFolder')}
          className="hidden max-md:flex"
          onClick={pick(onAdd)}
        />
        <MenuItem icon={<Pencil size={13} />} label={t('ui.rename')} onClick={pick(onRename)} />
        <div
          role="group"
          aria-label={t('ui.folderColor')}
          className="my-1 grid grid-cols-[repeat(5,max-content)] gap-1 border-y border-line p-2"
        >
          <button
            type="button"
            aria-label={t('ui.noColor')}
            aria-pressed={!folder.color}
            className="grid size-6 place-items-center rounded-md border border-line text-faint outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40 max-md:size-9"
            title={t('ui.noColor')}
            onClick={pick(() => onColor(null))}
          >
            <X size={13} />
          </button>
          {FOLDER_COLORS.map((c, idx) => (
            <button
              key={c}
              type="button"
              aria-label={`${t('ui.folderColor')} ${idx + 1}`}
              aria-pressed={folder.color === c}
              className={cn(
                'size-6 rounded-md border outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-accent/40 max-md:size-9',
                folder.color === c ? 'border-ink' : 'border-transparent'
              )}
              style={{ backgroundColor: c }}
              onClick={pick(() => onColor(c))}
            />
          ))}
        </div>
        <MenuItem
          icon={<Trash2 size={13} />}
          label={t('ui.deleteFolderItemsBecomeUncategorized')}
          className="text-danger-ink"
          onClick={pick(onRemove)}
        />
      </PopoverContent>
    </Popover>
  )
}
