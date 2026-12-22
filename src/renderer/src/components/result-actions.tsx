import { Download, RefreshCw, Square } from 'lucide-react'
import { useState } from 'react'
import { useT } from '../lib/i18n'
import { useGenerationStore } from '../stores/generation-store'
import { toast } from '../stores/toast-store'
import { QueueStrip } from './queue-strip'
import { Button } from './ui/button'

/**
 * 폰 폭 결과 탭 아래의 막대 — 저장과 다시 생성을 탭을 옮기거나 이미지를 길게 누르지 않고 한다.
 * 생성 버튼은 프롬프트 탭의 것과 같은 동작이고(지금 설정, 지금 매수), 생성 중에는 취소가 된다.
 */
export function ResultActions(): React.JSX.Element {
  const t = useT()
  const viewingFilePath = useGenerationStore((s) => s.viewingFilePath)
  const batchCount = useGenerationStore((s) => s.batchCount)
  const queueCount = useGenerationStore(
    (s) =>
      s.queue?.items.filter((i) => i.state === 'pending' || i.state === 'generating').length ?? 0
  )
  const generate = useGenerationStore((s) => s.generate)
  const cancelAll = useGenerationStore((s) => s.cancelAll)
  const [saving, setSaving] = useState(false)

  const save = async (): Promise<void> => {
    if (!viewingFilePath || saving) return
    setSaving(true)
    try {
      const { saved } = await window.nais.invoke('images:saveAs', { filePath: viewingFilePath })
      if (saved) toast(t('ui.saved'), 'success')
    } catch {
      toast(t('ui.saveFailed'), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <QueueStrip attentionOnly />
      <div className="flex shrink-0 gap-2">
        <Button
          size="lg"
          className="gap-2"
          disabled={!viewingFilePath || saving}
          onClick={() => void save()}
        >
          <Download size={16} aria-hidden /> {t('ui.saveImage')}
        </Button>
        {queueCount > 0 ? (
          <Button variant="danger" size="lg" className="flex-1" onClick={() => void cancelAll()}>
            <Square size={14} aria-hidden /> {t('ui.cancel')} ({queueCount})
          </Button>
        ) : (
          <Button
            variant="accent"
            size="lg"
            className="flex-1 gap-2"
            onClick={() => void generate()}
          >
            <RefreshCw size={15} aria-hidden />
            {t(viewingFilePath ? 'ui.generateAgain' : 'ui.generate')}
            {batchCount > 1 && (
              <span className="text-[12px]">{t('ui.valueImages', batchCount)}</span>
            )}
          </Button>
        )}
      </div>
    </>
  )
}
