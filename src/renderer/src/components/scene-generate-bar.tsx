import { Square } from 'lucide-react'
import { useT } from '../lib/i18n'
import { activeQueueCount } from '../lib/queue-view'
import { useGenerationStore } from '../stores/generation-store'
import { useScenesStore } from '../stores/scenes-store'
import { QueuePauseButton, QueuePausedNote } from './queue-pause'
import { QueueStrip } from './queue-strip'
import { Button } from './ui/button'

/**
 * 폰 폭 씬 화면 아래의 일괄 생성 막대. 넓은 화면에서는 왼쪽 프롬프트 패널의 생성 버튼이 같은 일을 하지만,
 * 폰에서는 그 패널이 다른 탭에 있어 예약한 화면에서 바로 생성·취소할 수 있게 한다.
 * 동작은 프롬프트 패널의 씬 생성 버튼과 같다(모든 프리셋의 예약을 프리셋 순서대로 큐에 넣는다).
 */
export function SceneGenerateBar(): React.JSX.Element {
  const t = useT()
  const reserved = useScenesStore((s) => s.reservedTotal)
  const generateReserved = useScenesStore((s) => s.generateReserved)
  const queueCount = useGenerationStore((s) => activeQueueCount(s.queue))
  const cancelAll = useGenerationStore((s) => s.cancelAll)

  return (
    <div className="flex shrink-0 flex-col gap-2">
      <QueueStrip />
      <QueuePausedNote />
      {queueCount > 0 ? (
        <div className="flex items-center gap-2">
          <QueuePauseButton />
          <Button variant="danger" size="lg" className="flex-1" onClick={() => void cancelAll()}>
            <Square size={14} /> {t('ui.cancel')} ({queueCount})
          </Button>
        </div>
      ) : (
        <Button
          variant="accent"
          size="lg"
          className="gap-2"
          disabled={reserved === 0}
          title={
            reserved === 0
              ? t('ui.queueScenesWithBeforeGenerating')
              : t('ui.generateValueQueuedImagesAcrossAllPresetsInPresetOrder', reserved)
          }
          onClick={() => void generateReserved()}
        >
          {t('ui.generateScenes')}
          {reserved > 0 && <span className="text-[12px]">{t('ui.valueImages', reserved)}</span>}
        </Button>
      )}
    </div>
  )
}
