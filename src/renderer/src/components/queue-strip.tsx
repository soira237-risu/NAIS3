import { ChevronRight, ListOrdered, Play, RotateCw } from 'lucide-react'
import { useMemo } from 'react'
import { useT } from '../lib/i18n'
import { countQueue } from '../lib/queue-view'
import { useGenerationStore } from '../stores/generation-store'
import { changeQueue, useQueuePanelStore } from '../stores/queue-panel-store'
import { Button } from './ui/button'

/**
 * 생성 버튼 위의 대기열 줄. 누르면 대기열 창이 열리고, 멈춘 대기열은 여기서 바로 이어 간다.
 * 한 장만 생성할 때는 나오지 않는다 — 누를 때마다 입력칸 높이가 바뀌지 않게.
 * attentionOnly면 사용자가 할 일이 있을 때(보류·실패)만 보인다.
 */
export function QueueStrip({
  attentionOnly = false
}: {
  attentionOnly?: boolean
}): React.JSX.Element | null {
  const t = useT()
  const items = useGenerationStore((s) => s.queue?.items)
  const setOpen = useQueuePanelStore((s) => s.setOpen)
  const { generating, waiting, held, retryable } = useMemo(() => countQueue(items ?? []), [items])

  if (held === 0 && retryable === 0 && (attentionOnly || waiting === 0)) return null

  const parts = [
    ...(generating > 0 ? [t('ui.queueGeneratingCountValue', generating)] : []),
    ...(waiting > 0 ? [t('ui.queueWaitingCountValue', waiting)] : []),
    ...(held > 0 ? [t('ui.queueHeldCountValue', held)] : []),
    ...(retryable > 0 ? [t('ui.queueFailedCountValue', retryable)] : [])
  ]
  const retry = (): void => {
    const ids = (items ?? []).filter((item) => item.retryable).map((item) => item.id)
    void changeQueue('queue:retry', { ids })
  }

  return (
    <div data-keyboard-fold data-queue-strip className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        aria-haspopup="dialog"
        title={t('ui.generationQueue')}
        className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-line bg-paper px-2.5 text-left text-[12px] text-muted outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/40 max-md:h-10"
        onClick={() => setOpen(true)}
      >
        <ListOrdered size={14} className="shrink-0" aria-hidden />
        <span className="sr-only">{t('ui.generationQueue')}</span>
        <span className="min-w-0 flex-1 truncate">{parts.join(' · ')}</span>
        <ChevronRight size={14} className="shrink-0" aria-hidden />
      </button>
      {held > 0 ? (
        <Button
          className="shrink-0 max-md:h-10"
          onClick={() => void changeQueue('queue:resume', undefined)}
        >
          <Play size={13} aria-hidden /> {t('ui.queueResume')}
        </Button>
      ) : (
        retryable > 0 && (
          <Button className="shrink-0 max-md:h-10" onClick={retry}>
            <RotateCw size={13} aria-hidden /> {t('ui.queueRetryFailedValue', retryable)}
          </Button>
        )
      )}
    </div>
  )
}
