import { useCallback, useState } from 'react'
import { isServerRuntime } from './compact'

/** What the Network Information API reports (Chromium only) */
export interface ConnectionInfo {
  downlink?: number
  effectiveType?: string
  saveData?: boolean
}

/**
 * Whether grids should ask for scaled-down thumbnails (`&w=`). The server makes a copy on the
 * first request for it (about 20–30 ms of CPU, see main/images/thumbnail-variants.ts), which only
 * pays off when the copy's smaller download saves more than that: in the web client on a slow or
 * data-saving connection. Chromium caps `downlink` at 10 Mbit/s, so anything below means a
 * measured slow link. The desktop app reads thumbnails from the local database, and browsers
 * without the API keep the stored thumbnails.
 */
export function wantsScaledThumbnails(
  serverRuntime: boolean,
  connection: ConnectionInfo | undefined
): boolean {
  if (!serverRuntime || !connection) return false
  if (connection.saveData) return true
  if (['slow-2g', '2g', '3g'].includes(connection.effectiveType ?? '')) return true
  const downlink = connection.downlink
  return typeof downlink === 'number' && downlink > 0 && downlink < 10
}

function scaledThumbnailsWanted(): boolean {
  const connection = (navigator as Navigator & { connection?: ConnectionInfo }).connection
  return wantsScaledThumbnails(isServerRuntime(), connection)
}

/** Widths are rounded up to this step, so resizing the window re-renders cards only now and then */
const STEP = 8

/** The width of a grid's first column in CSS px (0 when it is not a laid-out grid) */
export function gridColumnWidth(grid: Element): number {
  return parseFloat(getComputedStyle(grid).gridTemplateColumns) || 0
}

/** `sizes` for thumbnails in tiles `columnWidth` px wide: the short side the tile needs */
export function tileSizes(columnWidth: number, boxRatio = 1): string | undefined {
  if (!(columnWidth > 0)) return undefined
  const width = Math.ceil(columnWidth / STEP) * STEP
  // A tile taller than wide needs a landscape picture's short side to cover its height
  return `${Math.ceil(width * Math.max(1, boxRatio))}px`
}

/**
 * Measures a CSS grid's column width for thumbnail `sizes` (see thumbnailSources). Put the
 * returned ref on the grid element. `boxRatio` is a tile's height over its width. The value is
 * undefined until the grid is laid out, and always when scaled thumbnails are not wanted
 * (wantsScaledThumbnails); it follows window resizes and column changes.
 */
export function useGridThumbnailSizes(
  boxRatio = 1
): [(grid: HTMLElement | null) => (() => void) | undefined, string | undefined] {
  const [columnWidth, setColumnWidth] = useState(0)
  const ref = useCallback((grid: HTMLElement | null) => {
    if (!grid || !scaledThumbnailsWanted()) return undefined
    const read = (): void => {
      const width = gridColumnWidth(grid)
      if (width > 0) setColumnWidth(Math.ceil(width / STEP) * STEP)
    }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(grid)
    return () => observer.disconnect()
  }, [])
  return [ref, scaledThumbnailsWanted() ? tileSizes(columnWidth, boxRatio) : undefined]
}
