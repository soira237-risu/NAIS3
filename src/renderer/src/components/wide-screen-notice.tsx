import { useT } from '../lib/i18n'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'

/**
 * 폰 폭에서 넓은 화면 전용 기능(인페인트 마스크 편집 등)을 열려고 할 때 대신 보이는 안내.
 * 닫으면 onClose — 호출부가 그 기능을 연 상태를 취소한다.
 */
export function WideScreenNoticeDialog({
  title,
  onClose
}: {
  title: string
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[360px] p-5">
        <DialogTitle className="pr-8">{title}</DialogTitle>
        <DialogDescription className="mt-2 leading-relaxed">
          {t('ui.mobileWideScreenNotice')}
        </DialogDescription>
        <div className="mt-4 flex justify-end">
          <Button size="lg" onClick={onClose}>
            {t('ui.close')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
