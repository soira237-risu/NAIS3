import { useCompactLayout } from '../lib/compact'
import { useT } from '../lib/i18n'
import { useGenerationStore } from '../stores/generation-store'
import { MaskEditor } from './mask-editor'
import { WideScreenNoticeDialog } from './wide-screen-notice'

/** 전역 인페인트 마스크 에디터 — App에 1회 배치. 어느 이미지 우클릭이든 여기서 뜬다 */
export function InpaintHost(): React.JSX.Element | null {
  const target = useGenerationStore((s) => s.inpaintTarget)
  const confirm = useGenerationStore((s) => s.confirmInpaint)
  const cancel = useGenerationStore((s) => s.cancelInpaint)
  const compact = useCompactLayout()
  const t = useT()
  if (!target) return null
  // 마스크 편집은 넓은 화면 전용 — 폰 폭에서는 안내만 보이고 닫으면 인페인트를 취소한다
  if (compact) return <WideScreenNoticeDialog title={t('ui.inpaint')} onClose={cancel} />
  return (
    <MaskEditor
      imageBase64={target.base64}
      width={target.width}
      height={target.height}
      initialMaskBase64={target.initialMask}
      onCancel={cancel}
      onConfirm={confirm}
    />
  )
}
