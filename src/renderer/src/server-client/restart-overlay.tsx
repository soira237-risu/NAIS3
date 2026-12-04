import { Loader2 } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useT } from '../lib/i18n'
import type { ServerLifecycleState } from './server-lifecycle'

// Covers the app while the server restarts (server-lifecycle.ts), mounted by restart-overlay-root.ts
// in its own React root next to the app's, so no app component has to know about it. The page
// reloads when the new server answers, which is also what takes the overlay away.

export function RestartOverlay({ state }: { state: ServerLifecycleState }): React.JSX.Element {
  const t = useT()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Keyboard focus leaves the app behind the overlay
    panel.current?.focus()
  }, [])
  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
      <div
        ref={panel}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="nais-restart-title"
        aria-describedby="nais-restart-message"
        tabIndex={-1}
        className="flex w-full max-w-[420px] items-start gap-3 rounded-2xl border border-line bg-surface p-5 text-ink shadow-2xl outline-none"
      >
        <Loader2
          size={18}
          aria-hidden="true"
          className="mt-0.5 shrink-0 animate-spin text-accent-ink motion-reduce:animate-none"
        />
        <div className="min-w-0">
          <p id="nais-restart-title" className="text-[14px] font-medium">
            {state === 'reloading' ? t('ui.serverRestartedTitle') : t('ui.serverRestartingTitle')}
          </p>
          <p id="nais-restart-message" role="status" className="mt-1 text-[12.5px] text-muted">
            {state === 'reloading'
              ? t('ui.serverRestartedReloading')
              : t('ui.serverRestartingMessage')}
          </p>
        </div>
      </div>
    </div>
  )
}
