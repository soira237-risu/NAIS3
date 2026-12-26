import { createPortal } from 'react-dom'
import type { ThumbHoverPreview as Preview } from '../lib/thumb-hover-preview'

/** useThumbHoverPreview가 정한 자리에 띄우는 미리보기 (body에 portal) */
export function ThumbHoverPreview({ preview }: { preview: Preview | null }): React.ReactNode {
  return (
    preview &&
    createPortal(
      <img
        src={`data:image/webp;base64,${preview.src}`}
        className="pointer-events-none fixed z-50 size-44 rounded-lg border border-line object-cover shadow-2xl"
        style={{ top: preview.top, left: preview.left }}
        alt=""
      />,
      document.body
    )
  )
}
