/**
 * Stored webp thumbnails are served by the nais-image protocol instead of being shipped
 * through IPC as base64, so list responses stay small and Chromium decodes images lazily.
 */
const THUMBNAIL_SOURCES = ['image', 'library'] as const

/** Stored thumbnails fit inside this many pixels on their longer edge. */
export const STORED_THUMBNAIL_MAX_EDGE = 640
export type ThumbnailSource = (typeof THUMBNAIL_SOURCES)[number]

export function isThumbnailSource(value: string | null): value is ThumbnailSource {
  return (THUMBNAIL_SOURCES as readonly string[]).includes(value ?? '')
}

/**
 * The `v` param must change whenever a row id could point at different content. INTEGER PRIMARY
 * KEY ids are reused after the newest row is deleted, and created_at only has second precision,
 * so the version combines the row's created_at with its thumbnail byte length.
 */
export function thumbnailUrl(
  source: ThumbnailSource,
  id: number,
  createdAt: string,
  size: number
): string {
  const version = encodeURIComponent(`${createdAt}~${size}`)
  return `nais-image://local/?thumb=${source}&id=${id}&v=${version}`
}

/**
 * Smaller copies of a stored thumbnail. A grid tile is often 110–300 CSS px, but every stored
 * thumbnail is 640 px on its long side (about 438 px on the short side of a portrait image), so
 * Chromium decodes and the web client downloads two to four times the pixels a tile shows.
 * `&w=<short side>` asks the thumbnail route for a copy whose short side is at most that many
 * pixels; any other value of `w` is ignored and the stored thumbnail is answered.
 */
export const THUMBNAIL_WIDTHS = [192, 256, 320, 384] as const

/** The short side of a stored thumbnail of a portrait 832×1216 image (640 px long side) */
const STORED_SHORT_SIDE = 438

const THUMB_PARAM = /[?&]thumb=/

/** The requested short side of `url`, or null when it asks for the stored thumbnail */
export function thumbnailWidthParam(url: URL): number | null {
  const width = Number(url.searchParams.get('w'))
  return (THUMBNAIL_WIDTHS as readonly number[]).includes(width) ? width : null
}

/**
 * `srcset` for a stored-thumbnail URL (nais-image:// or the web client's /media), or undefined
 * for any other source (data: URLs, originals). Each candidate is described by its short side, so
 * with `sizes` set to the short side a tile needs, the browser picks the smallest copy that still
 * covers the tile at the screen's pixel density, and the stored thumbnail on dense screens.
 */
export function thumbnailSrcSet(url: string | null | undefined): string | undefined {
  if (!url || url.startsWith('data:') || !THUMB_PARAM.test(url)) return undefined
  return [
    ...THUMBNAIL_WIDTHS.map((width) => `${url}&w=${width} ${width}w`),
    `${url} ${STORED_SHORT_SIDE}w`
  ].join(', ')
}

/**
 * `srcSet` and `sizes` props for a thumbnail <img>, or none until the tile size is known (then
 * the img loads its `src`, the stored thumbnail, as before). `sizes` is a CSS length such as
 * "224px": the short side the tile needs (see useGridThumbnailSizes in the renderer).
 */
export function thumbnailSources(
  url: string | null | undefined,
  sizes: string | undefined
): { srcSet?: string; sizes?: string } {
  const srcSet = sizes ? thumbnailSrcSet(url) : undefined
  return srcSet ? { srcSet, sizes } : {}
}
