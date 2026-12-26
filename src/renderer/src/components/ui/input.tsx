import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils'

export function Input({ className, ...props }: ComponentProps<'input'>): React.JSX.Element {
  return (
    <input
      className={cn(
        'h-8 w-full rounded-md border border-line bg-paper px-2.5 text-[13px] text-ink outline-none transition-colors placeholder:text-muted focus:border-accent/50',
        className,
        // 폰 폭: 손가락으로 누를 수 있는 높이(40px). 호출부가 h-7·h-8을 줘도 이긴다
        'max-md:h-10'
      )}
      {...props}
    />
  )
}
