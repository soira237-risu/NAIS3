import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, getDbPath, initDb } from '../src/main/db'
import { listImages } from '../src/main/images/storage'
import { deleteImage, setImageFavorite } from '../src/main/scenes/repo'
import { indexImage, initSearchIndex } from '../src/main/search/indexer'
import { buildSearchWhere, HISTORY_SCOPE } from '../src/main/search/query'
import { resetSearchIndex } from '../src/main/search/schema'
import { compileSearchFilter } from '../src/shared/search-query'
import type { ImageSearchFilter } from '../src/shared/types'

const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'en-US' },
  BrowserWindow: {},
  dialog: {},
  safeStorage: { isEncryptionAvailable: () => false }
}))

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nais3-search-count-'))
  environment.directory = root
  initDb()
  expect(initSearchIndex()).toBe(true)
})

afterEach(() => {
  vi.restoreAllMocks()
  closeDb()
  rmSync(root, { recursive: true, force: true })
})

let seed = 0

function addHistory(prompt: string, favorite = false): number {
  const id = addImageRow(prompt, favorite)
  indexImage(id)
  return id
}

/** 색인하지 않은 히스토리 행 */
function addImageRow(prompt: string, favorite = false): number {
  const db = getDb()
  seed++
  const payload = JSON.stringify({
    input: prompt,
    model: 'nai-diffusion-4-5-full',
    parameters: { seed }
  })
  return Number(
    db
      .prepare(
        `INSERT INTO images (file_path, kind, seed, payload_json, favorite, created_at)
         VALUES (?, 't2i', ?, ?, ?, '2026-03-05 12:00:00')`
      )
      .run(join(root, `${seed}.png`), seed, payload, favorite ? 1 : 0).lastInsertRowid
  )
}

const total = (query: string, favoritesOnly = false): number =>
  listImages(60, 0, { query, ...(favoritesOnly ? { favoritesOnly } : {}) }).total

/** listImages가 맞는 행을 세는 COUNT 문장을 몇 번 준비했는지 (FTS·meta 문서 수 확인은 빼고) */
function countPrepares(): () => number {
  const prepare = vi.spyOn(getDb(), 'prepare')
  return () =>
    prepare.mock.calls.filter(
      ([sql]) =>
        String(sql).startsWith('SELECT COUNT(*) FROM image_search_') &&
        String(sql).includes(' WHERE ')
    ).length
}

describe('filtered history count cache', () => {
  it('counts once while scrolling the same filter', () => {
    for (let i = 0; i < 5; i++) addHistory('1girl, night sky')
    const counted = countPrepares()
    expect(total('night')).toBe(5)
    expect(listImages(2, 2, { query: 'night' }).total).toBe(5)
    expect(listImages(2, 4, { query: 'night' }).items).toHaveLength(1)
    expect(counted()).toBe(1)
    expect(total('sky')).toBe(5)
    expect(counted()).toBe(2)
  })

  it('counts a newly saved image', () => {
    addHistory('1girl, night sky')
    expect(total('night')).toBe(1)
    addHistory('2girls, night city')
    expect(total('night')).toBe(2)
  })

  it('drops a deleted image', () => {
    addHistory('1girl, night sky')
    const gone = addHistory('2girls, night city')
    expect(total('night')).toBe(2)
    deleteImage(gone, false)
    expect(total('night')).toBe(1)
  })

  it('follows a favorite toggle for a favorites-only filter', () => {
    const id = addHistory('1girl, night sky')
    addHistory('2girls, night city', true)
    expect(total('night', true)).toBe(1)
    setImageFavorite(id, true)
    expect(total('night', true)).toBe(2)
    setImageFavorite(id, false)
    expect(total('night', true)).toBe(1)
  })

  it('follows a search index reset (e.g. after a backup import)', () => {
    addHistory('1girl, night sky')
    expect(total('night')).toBe(1)
    resetSearchIndex(getDb())
    expect(total('night')).toBe(0)
  })

  it('counts Korean terms (instr scan) and their changes', () => {
    addHistory('1girl, 하츠네 미쿠')
    expect(total('미쿠')).toBe(1)
    addHistory('2girls, 미쿠')
    expect(total('미쿠')).toBe(2)
  })

  it('sees writes committed by another connection', () => {
    addHistory('1girl, night sky')
    expect(total('night')).toBe(1)
    const other = new Database(getDbPath())
    other.prepare('DELETE FROM images').run()
    other.close()
    expect(total('night')).toBe(0)
  })

  it('does not keep a count taken inside a transaction that rolls back', () => {
    addHistory('1girl, night sky')
    expect(total('night')).toBe(1)
    const db = getDb()
    db.exec('BEGIN')
    addHistory('2girls, night city')
    expect(total('night')).toBe(2)
    db.exec('ROLLBACK')
    expect(total('night')).toBe(1)
  })
})

describe('filtered history without matches', () => {
  it('returns no rows without looking for them', () => {
    addHistory('1girl, night sky')
    const prepare = vi.spyOn(getDb(), 'prepare')
    expect(listImages(60, 0, { query: '소녀' })).toEqual({
      items: [],
      total: 0,
      unfilteredTotal: 1
    })
    expect(listImages(60, 60, { query: 'night' })).toEqual({
      items: [],
      total: 1,
      unfilteredTotal: 1
    })
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes('FROM images i'))).toBe(false)
    expect(listImages(60, 0, { query: 'night' }).items).toHaveLength(1)
  })
})

describe('filtered history count straight from FTS', () => {
  const filters: ImageSearchFilter[] = [
    { query: 'night' },
    { query: 'nig' },
    { query: 'night sky' },
    { query: '"night sky"' },
    { query: 'night girl' },
    { query: 'artist:wlop' },
    { query: 'artist:wlop night' },
    { query: 'character:miku' },
    { query: 'artist:wlop character:miku' },
    { query: '-night' },
    { query: 'night -sky' },
    { query: '미쿠' },
    { query: 'night 미쿠' },
    { query: '12345' },
    { query: 'night', favoritesOnly: true },
    { query: 'night', models: ['nai-diffusion-4-5-full'] },
    { query: 'nomatch' }
  ]

  it('gives the same totals as counting the meta rows', () => {
    addHistory('1girl, night sky, artist:wlop')
    addHistory('2girls, night city, artist:mika_pikazo', true)
    addHistory('miku, 하츠네 미쿠, artist:wlop, night')
    addHistory('1girl, day sky')
    addHistory('nightingale, girl')
    const db = getDb()
    db.prepare(
      "UPDATE image_search_meta SET character_text = 'hatsune miku' WHERE image_id IN (1, 3)"
    ).run()
    for (const filter of filters) {
      const search = compileSearchFilter(filter)
      if (!search) throw new Error(`inactive filter ${JSON.stringify(filter)}`)
      const where = buildSearchWhere(db, HISTORY_SCOPE, search)
      const truth = db
        .prepare(`SELECT COUNT(*) FROM image_search_meta m WHERE ${where.sql}`)
        .pluck()
        .get(...where.params)
      expect({ filter, total: listImages(60, 0, filter).total }).toEqual({ filter, total: truth })
    }
  })

  it('is used only when every condition is a positive FTS term', () => {
    const fts = (filter: ImageSearchFilter): boolean => {
      const search = compileSearchFilter(filter)
      if (!search) throw new Error('inactive filter')
      return buildSearchWhere(getDb(), HISTORY_SCOPE, search).ftsMatch !== undefined
    }
    expect(fts({ query: 'night' })).toBe(true)
    expect(fts({ query: 'artist:wlop night' })).toBe(true)
    expect(fts({ query: '-night' })).toBe(false)
    expect(fts({ query: 'night -sky' })).toBe(false)
    expect(fts({ query: '미쿠' })).toBe(false)
    expect(fts({ query: 'night 미쿠' })).toBe(false)
    expect(fts({ query: '12345' })).toBe(false)
    expect(fts({ query: 'night', favoritesOnly: true })).toBe(false)
    expect(fts({ query: 'night', models: ['nai-diffusion-4-5-full'] })).toBe(false)
  })
})

/** 트리거 없이 meta 행만 지운다 — FTS에는 그 문서가 남는다 (손상·옛 버그·트리거를 잊은 쓰기 흉내) */
function deleteMetaOnly(id: number): void {
  const db = getDb()
  const trigger = db
    .prepare("SELECT sql FROM sqlite_master WHERE name = 'trg_image_search_meta_ad'")
    .pluck()
    .get() as string
  db.exec('DROP TRIGGER trg_image_search_meta_ad')
  db.prepare('DELETE FROM image_search_meta WHERE image_id = ?').run(id)
  db.exec(trigger)
}

/** 트리거 없이 meta 행만 넣는다 — FTS에는 그 문서가 없다 */
function insertMetaOnly(id: number, prompt: string): void {
  const db = getDb()
  const trigger = db
    .prepare("SELECT sql FROM sqlite_master WHERE name = 'trg_image_search_meta_ai'")
    .pluck()
    .get() as string
  db.exec('DROP TRIGGER trg_image_search_meta_ai')
  db.prepare(
    `INSERT INTO image_search_meta (image_id, kind, created_at, prompt_text) VALUES (?, 't2i', '', ?)`
  ).run(id, prompt)
  db.exec(trigger)
}

/** FTS 문서만 지운다 — meta 행은 남는다 */
function deleteFtsOnly(id: number): void {
  getDb()
    .prepare(
      `INSERT INTO image_search_fts(image_search_fts, rowid, prompt_text, artist_text, character_text)
       SELECT 'delete', image_id, prompt_text, artist_text, character_text
       FROM image_search_meta WHERE image_id = ?`
    )
    .run(id)
}

/** meta에서 센 참값 */
function metaTruth(query: string): number {
  const db = getDb()
  const search = compileSearchFilter({ query })
  if (!search) throw new Error('inactive filter')
  const where = buildSearchWhere(db, HISTORY_SCOPE, search)
  return db
    .prepare(`SELECT COUNT(*) FROM image_search_meta m WHERE ${where.sql}`)
    .pluck()
    .get(...where.params) as number
}

/** 끝까지 스크롤하며 받은 행 수와 마지막 total */
function scrollAll(query: string, limit: number): { rows: number; total: number } {
  let rows = 0
  let page = listImages(limit, 0, { query })
  for (;;) {
    rows += page.items.length
    if (rows >= page.total || page.items.length === 0) return { rows, total: page.total }
    page = listImages(limit, rows, { query })
  }
}

describe('FTS count when the FTS index drifts from the meta table', () => {
  it('uses the FTS count only while the document counts agree', () => {
    for (let i = 0; i < 3; i++) addHistory('1girl, night sky')
    const prepare = vi.spyOn(getDb(), 'prepare')
    const ftsCounts = (): number =>
      prepare.mock.calls.filter(([sql]) =>
        String(sql).startsWith('SELECT COUNT(*) FROM image_search_fts')
      ).length
    expect(total('night')).toBe(3)
    expect(total('sky')).toBe(3)
    expect(ftsCounts()).toBe(2)
    // 문서 수 확인은 DB 상태마다 한 번
    const checks = prepare.mock.calls.filter(([sql]) =>
      String(sql).startsWith('SELECT block FROM image_search_fts_data')
    )
    expect(checks).toHaveLength(1)
  })

  it('counts from meta when a meta row is gone but its FTS document stays', () => {
    const ids = [1, 2, 3, 4].map(() => addHistory('1girl, night sky'))
    expect(total('night')).toBe(4)
    deleteMetaOnly(ids[1])
    expect(metaTruth('night')).toBe(3)
    // 꽉 찬 첫 쪽에서 이미 맞다 — 문서 수 확인이 어긋남을 본다
    expect(listImages(2, 0, { query: 'night' }).total).toBe(3)
    expect(scrollAll('night', 2)).toEqual({ rows: 3, total: 3 })
  })

  it('counts from meta when an FTS document is gone but its meta row stays', () => {
    const ids = [1, 2, 3].map(() => addHistory('1girl, night sky'))
    expect(total('night')).toBe(3)
    deleteFtsOnly(ids[0])
    expect(metaTruth('night')).toBe(2)
    expect(listImages(1, 0, { query: 'night' }).total).toBe(2)
    expect(scrollAll('night', 2)).toEqual({ rows: 2, total: 2 })
  })

  it('corrects the total from the first short page when both drifts cancel out', () => {
    // FTS에만 남은 문서 하나 + FTS에 없는 meta 행 하나 — 문서 수는 같아 확인을 지나친다
    const ids = [1, 2, 3, 4, 5].map(() => addHistory('1girl, night sky'))
    const extra = addImageRow('2girls, day city')
    deleteMetaOnly(ids[2])
    insertMetaOnly(extra, 'night')
    expect(metaTruth('night')).toBe(4)
    const first = listImages(2, 0, { query: 'night' })
    expect(first.items).toHaveLength(2)
    expect(first.total).toBe(5) // FTS가 센 수 — 아직 어긋남을 모른다
    const last = listImages(2, 4, { query: 'night' })
    expect(last.items).toHaveLength(0)
    expect(last.total).toBe(4)
    // 이 DB 상태에서는 더 FTS로 세지 않는다
    expect(listImages(2, 0, { query: 'night' }).total).toBe(4)
    expect(scrollAll('night', 3)).toEqual({ rows: 4, total: 4 })
  })

  it('corrects a short last page that still has rows', () => {
    const ids = [1, 2, 3, 4, 5].map(() => addHistory('1girl, night sky'))
    const extra = addImageRow('2girls, day city')
    deleteMetaOnly(ids[0])
    insertMetaOnly(extra, 'night')
    expect(listImages(3, 0, { query: 'night' }).total).toBe(5)
    const last = listImages(3, 3, { query: 'night' })
    expect(last.items).toHaveLength(1)
    expect(last.total).toBe(4)
  })

  it('trusts the FTS count again after the index is rebuilt', () => {
    const ids = [1, 2, 3].map(() => addHistory('1girl, night sky'))
    deleteMetaOnly(ids[0])
    expect(total('night')).toBe(2)
    getDb().prepare("INSERT INTO image_search_fts(image_search_fts) VALUES ('rebuild')").run()
    const prepare = vi.spyOn(getDb(), 'prepare')
    expect(total('night')).toBe(2)
    expect(
      prepare.mock.calls.some(([sql]) =>
        String(sql).startsWith('SELECT COUNT(*) FROM image_search_fts')
      )
    ).toBe(true)
  })

  it('counts from meta inside a transaction', () => {
    addHistory('1girl, night sky')
    const db = getDb()
    db.exec('BEGIN')
    addHistory('2girls, night city')
    const prepare = vi.spyOn(db, 'prepare')
    expect(total('night')).toBe(2)
    expect(
      prepare.mock.calls.some(([sql]) =>
        String(sql).startsWith('SELECT COUNT(*) FROM image_search_fts')
      )
    ).toBe(false)
    db.exec('ROLLBACK')
    expect(total('night')).toBe(1)
  })
})
