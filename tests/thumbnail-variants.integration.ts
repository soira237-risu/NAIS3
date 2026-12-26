import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import sharp from '../src/main/sharp'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../src/main/db'
import { listImages, thumbnailForRequest } from '../src/main/images/storage'
import { clearThumbnailVariants } from '../src/main/images/thumbnail-variants'

const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'en-US' },
  BrowserWindow: {},
  dialog: {},
  safeStorage: { isEncryptionAvailable: () => false }
}))

const T1 = '2026-01-02 03:04:05'

/** A stored thumbnail as storage.ts makes it: 640 px long side, webp q90 */
async function storedThumb(width: number, height: number, alpha = false): Promise<Buffer> {
  const channels = alpha ? 4 : 3
  const raw = Buffer.alloc(width * height * channels)
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24
  return sharp(raw, { raw: { width, height, channels } })
    .resize(640, 640, { fit: 'inside' })
    .webp({ quality: 90 })
    .toBuffer()
}

function insert(id: number, thumb: Buffer | null): string {
  getDb()
    .prepare(
      `INSERT INTO images (id, file_path, thumbnail, payload_json, created_at) VALUES (?, ?, ?, '{}', ?)`
    )
    .run(id, `/${id}.png`, thumb, T1)
  return listImages(100, 0).items.find((item) => item.id === id)!.thumbnailUrl
}

async function request(url: string): Promise<{ data: Buffer; contentType: string } | null> {
  return thumbnailForRequest(new URL(url))
}

describe('scaled thumbnails', () => {
  let root: string
  let portrait: Buffer
  beforeAll(async () => {
    portrait = await storedThumb(832, 1216)
  })
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nais3-thumbnail-variants-'))
    environment.directory = root
    initDb()
    clearThumbnailVariants()
  })
  afterEach(() => {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  })

  it('answers the stored thumbnail without w and a smaller JPEG with w', async () => {
    const url = insert(1, portrait)
    const stored = await request(url)
    expect(stored).toEqual({ data: portrait, contentType: 'image/webp' })

    const small = await request(`${url}&w=256`)
    expect(small?.contentType).toBe('image/jpeg')
    expect(small!.data.length).toBeLessThan(portrait.length)
    const meta = await sharp(small!.data).metadata()
    expect([meta.width, meta.height]).toEqual([256, 374])
  })

  it('serves a repeated request from memory, without reading the row', async () => {
    const url = insert(1, portrait)
    const first = await request(`${url}&w=192`)
    getDb().exec('DELETE FROM images')
    const second = await request(`${url}&w=192`)
    expect(second?.data.equals(first!.data)).toBe(true)
    expect(await request(url)).toBeNull()
  })

  it('makes one copy for concurrent requests', async () => {
    const url = insert(1, portrait)
    const [a, b] = await Promise.all([request(`${url}&w=320`), request(`${url}&w=320`)])
    expect(a!.data).toBe(b!.data)
  })

  it('answers the stored thumbnail for unknown widths and URLs without a version', async () => {
    const url = insert(1, portrait)
    for (const w of ['100', '640', '256.5', 'abc', '']) {
      expect(await request(`${url}&w=${w}`)).toEqual({ data: portrait, contentType: 'image/webp' })
    }
    expect(await request('nais-image://local/?thumb=image&id=1&w=256')).toEqual({
      data: portrait,
      contentType: 'image/webp'
    })
  })

  it('keeps thumbnails that are already small and falls back on unreadable bytes', async () => {
    const tiny = await sharp({
      create: { width: 150, height: 200, channels: 3, background: '#123456' }
    })
      .webp()
      .toBuffer()
    const tinyUrl = insert(1, tiny)
    expect(await request(`${tinyUrl}&w=256`)).toEqual({ data: tiny, contentType: 'image/webp' })

    const broken = Buffer.from('not a picture')
    const brokenUrl = insert(2, broken)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await request(`${brokenUrl}&w=256`)).toEqual({ data: broken, contentType: 'image/webp' })
    expect(await request(`${brokenUrl}&w=256`)).toEqual({ data: broken, contentType: 'image/webp' })
  })

  it('keeps transparency as webp', async () => {
    const url = insert(1, await storedThumb(832, 1216, true))
    const small = await request(`${url}&w=256`)
    expect(small?.contentType).toBe('image/webp')
    expect((await sharp(small!.data).metadata()).hasAlpha).toBe(true)
  })

  it('does not reuse a copy when a deleted id is reused', async () => {
    const before = insert(1, portrait)
    const first = await request(`${before}&w=256`)
    getDb().exec('DELETE FROM images')
    const other = await storedThumb(1216, 832)
    const after = insert(1, other)
    expect(after).not.toBe(before)
    const second = await request(`${after}&w=256`)
    expect(second!.data.equals(first!.data)).toBe(false)
    const meta = await sharp(second!.data).metadata()
    expect([meta.width, meta.height]).toEqual([374, 256])
  })
})
