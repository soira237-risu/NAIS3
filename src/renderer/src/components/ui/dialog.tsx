import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useCallback, useRef, type ComponentProps } from 'react'
import { useCompactLayout, useVisualViewportHeight } from '../../lib/compact'
import { useT } from '../../lib/i18n'
import { cn } from '../../lib/utils'
import { hasActiveSelectPopup } from './select'

export const Dialog = DialogPrimitive.Root
export const DialogTrigger = DialogPrimitive.Trigger
export const DialogClose = DialogPrimitive.Close

function hasOpenInteractivePopper(): boolean {
  for (const el of document.querySelectorAll('[data-radix-popper-content-wrapper]')) {
    if (!el.querySelector('[role="tooltip"]')) return true
  }
  return false
}

function hasOpenNestedPopup(): boolean {
  return Boolean(
    hasActiveSelectPopup() ||
    hasOpenInteractivePopper() ||
    document.querySelector('[data-radix-select-content]') ||
    document.querySelector('[role="listbox"][data-state="open"]')
  )
}

function isNestedPopupInteraction(target: HTMLElement | null): boolean {
  const popper = target?.closest('[data-radix-popper-content-wrapper]')
  return Boolean(
    hasOpenNestedPopup() ||
    (popper && !popper.querySelector('[role="tooltip"]')) ||
    target?.closest('[data-radix-select-content]') ||
    target?.closest('[role="listbox"][data-state="open"]') ||
    target?.closest('[data-prompt-suggestions]')
  )
}

/**
 * 폰 폭(compact)에서 화면을 꽉 채우는 시트로 바꾸는 클래스. 가운데 정렬용 translate를 없애야 닫기 버튼의
 * fixed가 화면 기준이 된다(translate도 fixed 자식의 기준 상자를 만든다). 위쪽은 닫기 버튼 줄만큼 비운다.
 * compact일 때만 붙으므로 넓은 화면의 배치는 그대로다
 */
export const COMPACT_SHEET_CLASS =
  'max-md:left-0 max-md:top-0 max-md:translate-none max-md:h-dvh max-md:max-h-none max-md:w-full max-md:max-w-none max-md:rounded-none max-md:border-0 max-md:overflow-y-auto max-md:overscroll-contain max-md:pt-[calc(env(safe-area-inset-top)+3.25rem)] max-md:pb-[env(safe-area-inset-bottom)]'

/** 시트의 닫기 버튼 — 내용이 스크롤돼도 오른쪽 위에 남고, 손가락 크기(40px)다 */
const COMPACT_SHEET_CLOSE_CLASS =
  'max-md:fixed max-md:right-[calc(env(safe-area-inset-right)+0.5rem)] max-md:top-[calc(env(safe-area-inset-top)+0.5rem)] max-md:size-10 max-md:rounded-full max-md:bg-surface-2'

export function DialogContent({
  className,
  hideClose,
  children,
  compactSheet = false,
  style,
  ref,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
  /** 폰 폭에서 전체 화면 시트로 연다 (내용이 많은 대화상자) */
  compactSheet?: boolean
  hideClose?: boolean
}): React.JSX.Element {
  const t = useT()
  const compact = useCompactLayout()
  const sheet = compactSheet && compact
  // 가상 키보드가 올라오면 보이는 영역에 맞춰 줄인다 — 입력칸이 키보드 뒤로 숨지 않게
  const sheetHeight = useVisualViewportHeight(sheet)
  // Radix passes the document-level keydown to onEscapeKeyDown, so its currentTarget is the
  // document. Keep our own handle on the content to scope the find-bar check to this dialog.
  const contentRef = useRef<HTMLDivElement | null>(null)
  const setContentRef = useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref]
  )
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
      <DialogPrimitive.Content
        className={cn(
          'fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-[460px] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-2xl border border-line bg-surface text-ink shadow-2xl outline-none',
          // 폰 폭: 높이가 정해지지 않은 대화상자도 화면 안에 두고 안에서 스크롤한다
          'max-md:max-h-[calc(100dvh-2rem)] max-md:overflow-y-auto',
          className,
          sheet && COMPACT_SHEET_CLASS
        )}
        // Marks an app modal for keyboard guards (see lib/modal-guard). Callers may name it.
        data-app-modal=""
        style={sheet && sheetHeight !== null ? { ...style, height: sheetHeight } : style}
        data-compact-sheet={sheet ? '' : undefined}
        {...props}
        ref={setContentRef}
        // Let nested popups such as Select, Popover, and portaled prompt completions close
        // themselves before the dialog sees the same outside interaction as a dismiss request.
        onPointerDownOutside={(e) => {
          const target = e.target as HTMLElement | null
          if (isNestedPopupInteraction(target)) {
            e.preventDefault()
            return
          }
          props.onPointerDownOutside?.(e)
        }}
        onFocusOutside={(e) => {
          const target = e.target as HTMLElement | null
          if (isNestedPopupInteraction(target)) {
            e.preventDefault()
            return
          }
          props.onFocusOutside?.(e)
        }}
        onInteractOutside={(e) => {
          const target = e.target as HTMLElement | null
          if (isNestedPopupInteraction(target)) {
            e.preventDefault()
            return
          }
          props.onInteractOutside?.(e)
        }}
        onEscapeKeyDown={(e) => {
          if (
            document.querySelector('[data-prompt-suggestions="active"]') ||
            contentRef.current?.querySelector('[data-prompt-find]')
          ) {
            e.preventDefault()
            return
          }
          props.onEscapeKeyDown?.(e)
        }}
      >
        {children}
        {!hideClose && (
          <DialogPrimitive.Close
            aria-label={t('ui.close')}
            className={cn(
              'absolute right-2.5 top-2.5 z-10 grid size-7 place-items-center rounded-md bg-surface/90 text-muted outline-none transition-colors hover:bg-surface-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40',
              sheet && COMPACT_SHEET_CLOSE_CLASS
            )}
          >
            <X size={16} />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>): React.JSX.Element {
  return (
    <DialogPrimitive.Title
      className={cn('text-[15px] font-semibold text-ink', className)}
      {...props}
    />
  )
}

export function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Description>): React.JSX.Element {
  return (
    <DialogPrimitive.Description className={cn('text-[12px] text-muted', className)} {...props} />
  )
}
