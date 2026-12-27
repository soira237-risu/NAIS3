import { describe, expect, it } from 'vitest'
import { tileSizes, wantsScaledThumbnails } from '../src/renderer/src/lib/thumbnail-sizes'
import {
  thumbnailSources,
  thumbnailSrcSet,
  thumbnailUrl,
  thumbnailWidthParam
} from '../src/shared/thumbnail-url'

describe('thumbnailSrcSet', () => {
  const url = thumbnailUrl('image', 7, '2026-01-02 03:04:05', 99)

  it('offers the scaled copies and the stored thumbnail, by short side', () => {
    expect(thumbnailSrcSet(url)).toBe(
      [
        `${url}&w=192 192w`,
        `${url}&w=256 256w`,
        `${url}&w=320 320w`,
        `${url}&w=384 384w`,
        `${url} 438w`
      ].join(', ')
    )
  })

  it('works on the web client media route', () => {
    const media = '/media?thumb=library&id=3&v=x~1'
    expect(thumbnailSrcSet(media)?.startsWith(`${media}&w=192 192w, `)).toBe(true)
  })

  it('sets srcSet and sizes only once the tile size is known', () => {
    expect(thumbnailSources(url, undefined)).toEqual({})
    expect(thumbnailSources(url, '224px')).toEqual({ srcSet: thumbnailSrcSet(url), sizes: '224px' })
    expect(thumbnailSources('data:image/webp;base64,AAAA', '224px')).toEqual({})
    expect(thumbnailSources('', '224px')).toEqual({})
  })

  it('leaves other sources alone', () => {
    expect(thumbnailSrcSet('')).toBeUndefined()
    expect(thumbnailSrcSet(null)).toBeUndefined()
    expect(thumbnailSrcSet('data:image/webp;base64,AAAA')).toBeUndefined()
    expect(thumbnailSrcSet('nais-image://local/?path=%2Fa.png')).toBeUndefined()
    expect(thumbnailSrcSet('/media?path=%2Fthumb%3D1.png')).toBeUndefined()
  })
})

describe('thumbnailWidthParam', () => {
  it('accepts only the offered widths', () => {
    const at = (w: string): number | null =>
      thumbnailWidthParam(new URL(`nais-image://local/?w=${w}`))
    expect(at('256')).toBe(256)
    expect(at('384')).toBe(384)
    expect(at('255')).toBeNull()
    expect(at('640')).toBeNull()
    expect(at('')).toBeNull()
    expect(thumbnailWidthParam(new URL('nais-image://local/?thumb=image'))).toBeNull()
  })
})

describe('tileSizes', () => {
  it('rounds the column width up to 8 px', () => {
    expect(tileSizes(222)).toBe('224px')
    expect(tileSizes(224)).toBe('224px')
    expect(tileSizes(110.6)).toBe('112px')
  })

  it('covers the height of tiles taller than wide', () => {
    expect(tileSizes(208, 1216 / 832)).toBe('304px')
    expect(tileSizes(208, 832 / 1216)).toBe('208px')
  })

  it('is undefined before layout', () => {
    expect(tileSizes(0)).toBeUndefined()
    expect(tileSizes(Number.NaN)).toBeUndefined()
  })
})

describe('wantsScaledThumbnails', () => {
  it('asks for scaled copies only in the web client on a slow or data-saving link', () => {
    expect(wantsScaledThumbnails(true, { downlink: 1.45, effectiveType: '4g' })).toBe(true)
    expect(wantsScaledThumbnails(true, { downlink: 10, effectiveType: '4g' })).toBe(false)
    expect(wantsScaledThumbnails(true, { downlink: 10, saveData: true })).toBe(true)
    expect(wantsScaledThumbnails(true, { effectiveType: '3g' })).toBe(true)
    expect(wantsScaledThumbnails(true, { downlink: 0 })).toBe(false)
    expect(wantsScaledThumbnails(true, undefined)).toBe(false)
    expect(wantsScaledThumbnails(false, { downlink: 1, saveData: true })).toBe(false)
  })
})
