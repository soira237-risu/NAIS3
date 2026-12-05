import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../src/main/db'
import { addRefImagesFrom, createRefFolder, refImagePreview } from '../src/main/refs/repo'
import sharp from '../src/main/sharp'

const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'en-US' },
  BrowserWindow: {},
  dialog: {},
  safeStorage: { isEncryptionAvailable: () => false }
}))

function png(): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 40, b: 90 } }
  })
    .png()
    .toBuffer()
}

async function writeImage(path: string): Promise<string> {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, await png())
  return path
}

describe('adding references from existing images', () => {
  let root: string
  let outputDir: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nais3-ref-images-'))
    environment.directory = root
    // app.getPath('pictures') is the same temp root, so the default save folder is under it
    outputDir = join(root, 'NAIS3', 'NAIS3_output')
    initDb()
  })
  afterEach(() => {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  })

  it('copies an image from the save folder into the vibe library', async () => {
    const src = await writeImage(join(outputDir, 'portrait.png'))
    const result = await addRefImagesFrom('vibe', null, [src], [])
    expect(result).toEqual({ count: 1, failed: 0 })
    const rows = getDb().prepare('SELECT name, file_path, thumbnail FROM vibe_images').all() as {
      name: string
      file_path: string
      thumbnail: Buffer | null
    }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe('portrait')
    expect(rows[0].file_path.startsWith(join(root, 'refs'))).toBe(true)
    expect(rows[0].file_path).not.toBe(src)
    expect(rows[0].thumbnail?.length).toBeGreaterThan(0)
  })

  it('rejects paths outside the image folders, relative paths and non-images', async () => {
    const outside = await writeImage(join(root, 'elsewhere', 'secret.png'))
    mkdirSync(outputDir, { recursive: true })
    const textFile = join(outputDir, 'notes.txt')
    writeFileSync(textFile, 'not an image')
    const fakePng = join(outputDir, 'broken.png')
    writeFileSync(fakePng, 'not an image either')
    const result = await addRefImagesFrom(
      'charref',
      null,
      [outside, 'NAIS3/NAIS3_output/portrait.png', textFile, fakePng, join(outputDir, 'gone.png')],
      []
    )
    expect(result).toEqual({ count: 0, failed: 5 })
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM charref_images').get()).toEqual({ n: 0 })
  })

  it('adds dropped base64 images and skips undecodable ones', async () => {
    const dataUrl = `data:image/png;base64,${(await png()).toString('base64')}`
    const result = await addRefImagesFrom(
      'charref',
      null,
      [],
      [
        { name: 'dropped.png', base64: dataUrl },
        { name: 'text.png', base64: Buffer.from('hello').toString('base64') },
        { name: 'empty.png', base64: '' }
      ]
    )
    expect(result).toEqual({ count: 1, failed: 2 })
    const row = getDb().prepare('SELECT name, file_path FROM charref_images').get() as {
      name: string
      file_path: string
    }
    expect(row.name).toBe('dropped')
    expect(row.file_path.endsWith('.png')).toBe(true)
  })

  it('keeps an existing folder and falls back to the root for unknown folders', async () => {
    const src = await writeImage(join(outputDir, 'a.png'))
    const folderId = createRefFolder('vibe', 'Folder')
    await addRefImagesFrom('vibe', folderId, [src], [])
    await addRefImagesFrom('vibe', folderId + 100, [src], [])
    const folders = getDb()
      .prepare('SELECT folder_id FROM vibe_images ORDER BY sort_order')
      .all() as { folder_id: number | null }[]
    expect(folders.map((r) => r.folder_id)).toEqual([folderId, null])
  })
})

describe('larger reference previews', () => {
  let root: string
  let outputDir: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nais3-ref-preview-'))
    environment.directory = root
    outputDir = join(root, 'NAIS3', 'NAIS3_output')
    initDb()
  })
  afterEach(() => {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  })

  async function addWide(kind: 'vibe' | 'charref'): Promise<{ id: number; file_path: string }> {
    const src = join(outputDir, 'wide.png')
    mkdirSync(outputDir, { recursive: true })
    writeFileSync(
      src,
      await sharp({
        create: { width: 2400, height: 1200, channels: 3, background: { r: 10, g: 120, b: 60 } }
      })
        .png()
        .toBuffer()
    )
    await addRefImagesFrom(kind, null, [src], [])
    const table = kind === 'vibe' ? 'vibe_images' : 'charref_images'
    return getDb().prepare(`SELECT id, file_path FROM ${table}`).get() as {
      id: number
      file_path: string
    }
  }

  it('shrinks the stored original to 1600px without cropping it like the list thumbnail', async () => {
    const { id } = await addWide('charref')
    const preview = await refImagePreview('charref', id)
    expect(preview).not.toBeNull()
    const meta = await sharp(Buffer.from(preview!, 'base64')).metadata()
    expect(meta).toMatchObject({ format: 'webp', width: 1600, height: 800 })
    // 같은 id라도 다른 표(바이브)에는 없다
    expect(await refImagePreview('vibe', id)).toBeNull()
  })

  it('does not enlarge small originals', async () => {
    const src = await writeImage(join(outputDir, 'tiny.png'))
    await addRefImagesFrom('vibe', null, [src], [])
    const { id } = getDb().prepare('SELECT id FROM vibe_images').get() as { id: number }
    const meta = await sharp(Buffer.from((await refImagePreview('vibe', id))!, 'base64')).metadata()
    expect(meta).toMatchObject({ width: 8, height: 8 })
  })

  it('answers null for unknown ids, missing files and encoded-only vibes', async () => {
    expect(await refImagePreview('charref', 999)).toBeNull()
    expect(await refImagePreview('charref', Number.NaN)).toBeNull()
    const { id, file_path } = await addWide('vibe')
    rmSync(file_path)
    expect(await refImagePreview('vibe', id)).toBeNull()
    getDb()
      .prepare('UPDATE vibe_images SET file_path = ? WHERE id = ?')
      .run(join(root, 'refs', 'restored.nais3vibe'), id)
    // 확장자로 가린다 — 내용이 이미지로 읽히더라도 인코딩 전용 바이브에는 원본이 없다
    writeFileSync(join(root, 'refs', 'restored.nais3vibe'), await png())
    expect(await refImagePreview('vibe', id)).toBeNull()
  })
})
