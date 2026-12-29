import { describe, expect, it } from 'vitest'
import { tileSizes, wantsScaledThumbnails } from '../src/renderer/src/lib/thumbnail-sizes'
import { thumbnailSrcSet } from '../src/shared/thumbnail-url'

describe('thumbnailSrcSet', () => {
  it('leaves other sources alone', () => {
    expect(thumbnailSrcSet('')).toBeUndefined()
    expect(thumbnailSrcSet(null)).toBeUndefined()
    expect(thumbnailSrcSet('data:image/webp;base64,AAAA')).toBeUndefined()
    expect(thumbnailSrcSet('nais-image://local/?path=%2Fa.png')).toBeUndefined()
    expect(thumbnailSrcSet('/media?path=%2Fthumb%3D1.png')).toBeUndefined()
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
