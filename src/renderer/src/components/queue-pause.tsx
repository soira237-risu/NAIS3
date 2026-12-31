import { Pause, Play } from 'lucide-react'
import { useT } from '../lib/i18n'
import { activeQueueCount, countQueue } from '../lib/queue-view'
import { useGenerationStore } from '../stores/generation-store'
import { Button } from './ui/button'

/**
 * 폰 폭 씬 막대의 일시정지 버튼과 안내 줄. 프롬프트 패널의 것과 같은 일을 한다 — 폰에서는 그 패널이
 * 다른 탭에 있다. 생성 중인 장은 끝까지 가고 다음 장부터 멈춘다.
 */
export function QueuePauseButton(): React.JSX.Element | null {
  const t = useT()
  const active = useGenerationStore((s) => activeQueueCount(s.queue) > 0)
  const paused = useGenerationStore((s) => s.queue?.paused ?? false)
  const setQueuePaused = useGenerationStore((s) => s.setQueuePaused)
  if (!active) return null
  const label = paused ? t('ui.resumeQueue') : t('ui.pauseQueueAfterCurrentImage')
  return (
    <Button
      size="icon"
      variant={paused ? 'accent' : 'default'}
      className="size-10 shrink-0"
      aria-label={label}
      title={label}
      onClick={() => void setQueuePaused(!paused)}
    >
      {paused ? <Play size={15} /> : <Pause size={15} />}
    </Button>
  )
}

export function QueuePausedNote(): React.JSX.Element | null {
  const t = useT()
  const queue = useGenerationStore((s) => s.queue)
  if (!queue?.paused) return null
  const { generating, waiting } = countQueue(queue.items)
  if (generating + waiting === 0) return null
  return (
    <p className="px-1 text-[11.5px] text-accent-ink" role="status">
      {generating > 0
        ? t('ui.queuePausingAfterCurrentImage')
        : t('ui.queuePausedValueWaiting', waiting)}
    </p>
  )
}
