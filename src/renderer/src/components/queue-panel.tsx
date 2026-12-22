import { CircleAlert, Clock, Loader2, Pause, Play, RotateCw, X } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import type { MessageId } from '@shared/i18n'
import { searchModelLabel } from '@shared/search-query'
import type { QueueItemDetail, QueueItemSummary } from '@shared/types'
import { useT } from '../lib/i18n'
import { countQueue, listedQueueItems } from '../lib/queue-view'
import { useGenerationStore } from '../stores/generation-store'
import { changeQueue, useQueuePanelStore } from '../stores/queue-panel-store'
import { LazyRow, LazyRows } from './lazy-row'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'

const ROW_HEIGHT = 53

/** 대기열 창 — 차례와 내용을 보고, 하나씩 취소하거나 실패한 것만 다시 넣는다 */
export function QueuePanel(): React.JSX.Element | null {
  const open = useQueuePanelStore((s) => s.open)
  return open ? <QueuePanelBody /> : null
}

function QueuePanelBody(): React.JSX.Element {
  const t = useT()
  const queue = useGenerationStore((s) => s.queue)
  const setOpen = useQueuePanelStore((s) => s.setOpen)
  const details = useQueuePanelStore((s) => s.details)
  const loadDetails = useQueuePanelStore((s) => s.loadDetails)
  const items = useMemo(() => listedQueueItems(queue?.items ?? []), [queue])
  const { generating, waiting, held, failed, retryable } = useMemo(() => countQueue(items), [items])
  const active = generating + waiting + held

  // 창을 연 때와, 열어 둔 동안 새 항목이 들어온 때 읽는다
  const newest = items.reduce((last, { id }) => (details.has(id) ? last : id), '')
  useEffect(() => {
    if (newest) void loadDetails()
  }, [newest, loadDetails])

  const ids = (match: (item: QueueItemSummary) => boolean): string[] =>
    items.filter(match).map((item) => item.id)
  const counts = [
    ...(generating > 0 ? [t('ui.queueGeneratingCountValue', generating)] : []),
    ...(waiting > 0 ? [t('ui.queueWaitingCountValue', waiting)] : []),
    ...(held > 0 ? [t('ui.queueHeldCountValue', held)] : []),
    ...(failed > 0 ? [t('ui.queueFailedCountValue', failed)] : [])
  ]

  return (
    <Dialog open onOpenChange={setOpen}>
      <DialogContent
        compactSheet
        className="flex max-h-[80vh] max-w-xl flex-col p-0"
        // 첫 버튼은 생성 중인 이미지의 취소다. 거기에 초점을 두면 엔터 한 번에 취소된다
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement).focus()
        }}
      >
        <div className="shrink-0 border-b border-line py-3.5 pl-5 pr-12 max-md:pl-4 max-md:pt-0">
          <DialogTitle>{t('ui.generationQueue')}</DialogTitle>
          <DialogDescription className="mt-0.5">
            {counts.length > 0 ? counts.join(' · ') : t('ui.queueEmpty')}
          </DialogDescription>
        </div>

        {held > 0 && queue?.hold && (
          <div className="flex shrink-0 items-center gap-3 border-b border-line bg-surface-2/50 px-5 py-2.5 max-md:px-4">
            <p className="min-w-0 flex-1 text-[12.5px] text-ink">
              {queue.hold.reason
                ? t('ui.queueHeldAfterStopValue', queue.hold.reason)
                : t('ui.queueHeldAfterRestart')}
            </p>
            <Button
              variant="accent"
              className="shrink-0 max-md:h-10"
              onClick={() => void changeQueue('queue:resume', undefined)}
            >
              <Play size={13} aria-hidden /> {t('ui.queueResume')}
            </Button>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <LazyRows rowHeight={ROW_HEIGHT} className="flex flex-col divide-y divide-line">
            {items.map((item) => (
              <LazyRow key={item.id}>
                {() => <QueueRow item={item} detail={details.get(item.id)} />}
              </LazyRow>
            ))}
          </LazyRows>
        </div>

        {(active > 0 || failed > 0) && (
          <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-line px-5 py-3 max-md:px-4">
            {failed > 0 && (
              <Button
                variant="ghost"
                className="max-md:h-10"
                onClick={() =>
                  void changeQueue('queue:dismiss', { ids: ids((i) => i.state === 'failed') })
                }
              >
                {t('ui.queueClearFailed')}
              </Button>
            )}
            {retryable > 0 && (
              <Button
                className="max-md:h-10"
                onClick={() =>
                  void changeQueue('queue:retry', { ids: ids((i) => i.retryable === true) })
                }
              >
                <RotateCw size={13} aria-hidden /> {t('ui.queueRetryFailedValue', retryable)}
              </Button>
            )}
            {active > 0 && (
              <Button
                variant="danger"
                className="max-md:h-10"
                onClick={() =>
                  void changeQueue('queue:cancel', { ids: ids((i) => i.state !== 'failed') })
                }
              >
                {t('ui.queueCancelAllValue', active)}
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

const STATE_LABEL: Partial<Record<QueueItemSummary['state'], MessageId>> = {
  generating: 'ui.generating',
  pending: 'ui.queueStateWaiting',
  held: 'ui.queueStateHeld',
  failed: 'ui.queueStateFailed'
}

function StateIcon({ state }: { state: QueueItemSummary['state'] }): React.JSX.Element {
  if (state === 'generating')
    return <Loader2 size={15} className="animate-spin text-accent motion-reduce:animate-none" />
  if (state === 'failed') return <CircleAlert size={15} className="text-danger-ink" />
  if (state === 'held') return <Pause size={15} />
  return <Clock size={15} />
}

function QueueRow({
  item,
  detail
}: {
  item: QueueItemSummary
  detail: QueueItemDetail | undefined
}): React.JSX.Element {
  const t = useT()
  const { id, state, error, retryable } = item
  const label = STATE_LABEL[state]
  const facts = detail
    ? [
        ...(detail.sceneName ? [detail.sceneName] : []),
        `${detail.width}×${detail.height}`,
        searchModelLabel(detail.model)
      ]
    : []
  const givenBack = state === 'failed' && !retryable && detail?.sceneName !== undefined

  return (
    <div
      data-queue-item={state}
      className="flex min-h-[52px] items-center gap-3 px-5 py-1.5 max-md:min-h-14 max-md:px-4"
    >
      <span className="shrink-0 text-muted" aria-hidden>
        <StateIcon state={state} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] text-ink" title={detail?.prompt}>
          {detail ? detail.prompt || '—' : ' '}
        </p>
        <p className="truncate text-[11.5px] text-muted">
          {[...(label ? [t(label)] : []), ...facts].join(' · ')}
        </p>
        {state === 'failed' && error && (
          <p className="text-[11.5px] leading-snug text-danger-ink [overflow-wrap:anywhere]">
            {error}
            {givenBack && ' ' + t('ui.queueReturnedToScene')}
          </p>
        )}
      </div>
      {state === 'failed' ? (
        retryable && (
          <RowButton
            label={t('ui.retry')}
            onClick={() => void changeQueue('queue:retry', { ids: [id] })}
          >
            <RotateCw size={15} aria-hidden />
          </RowButton>
        )
      ) : (
        <RowButton
          label={t('ui.queueCancelItem')}
          onClick={() => void changeQueue('queue:cancel', { ids: [id] })}
        >
          <X size={16} aria-hidden />
        </RowButton>
      )}
    </div>
  )
}

function RowButton({
  label,
  onClick,
  children
}: {
  label: string
  onClick: () => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Button
      size="icon"
      variant="ghost"
      className="shrink-0 max-md:size-10"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}
