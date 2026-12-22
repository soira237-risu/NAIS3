import { WifiOff } from 'lucide-react'
import { useT } from '../lib/i18n'

// Shown over the top of the app while the server cannot be reached (connection-status.ts). It lives
// in its own React root like the restart overlay, so no app component has to know about it.

export function ConnectionBanner({ onRetry }: { onRetry: () => void }): React.JSX.Element {
  const t = useT()
  return (
    <div className="pointer-events-none fixed inset-x-0 top-[env(safe-area-inset-top)] z-[210] flex justify-center px-2 pt-1">
      <div className="pointer-events-auto flex max-w-full items-center gap-2.5 rounded-xl border border-danger/40 bg-surface/95 py-1.5 pl-3 pr-1.5 text-ink shadow-xl backdrop-blur">
        <WifiOff size={16} aria-hidden className="shrink-0 text-danger-ink" />
        <p role="status" className="min-w-0 text-[12.5px] leading-snug">
          {t('ui.serverConnectionLost')}
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="h-8 shrink-0 rounded-lg bg-surface-2 px-3 text-[12.5px] font-medium text-ink outline-none transition-colors hover:bg-line focus-visible:ring-2 focus-visible:ring-accent/40"
        >
          {t('ui.retry')}
        </button>
      </div>
    </div>
  )
}
