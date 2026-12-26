import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  libraryRoot: vi.fn()
}))

vi.mock('../src/main/db', () => ({ getDb: mocks.getDb }))
vi.mock('../src/main/db/settings', () => ({
  getSetting: () => null,
  setSetting: (key: string, value: string) => {
    mocks
      .getDb()
      .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      .run(key, value)
  }
}))
vi.mock('../src/main/images/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/images/storage')>()),
  libraryRoot: mocks.libraryRoot
}))

import { restoreBackupDatabase } from '../src/main/backup/repo'
import { migrations } from '../src/main/db/migrations'
import { deleteImage, setImageFavorite } from '../src/main/scenes/repo'
import { indexImage, initSearchIndex } from '../src/main/search/indexer'
import { searchFacets } from '../src/main/search/query'
import { ensureSearchSchema, resetSearchIndex } from '../src/main/search/schema'
import type { SearchFacets } from '../src/shared/types'

let dir: string
let path: string
let db: Database.Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nais3-facets-cache-'))
  path = join(dir, 'nais3.db')
  db = new Database(path)
  db.pragma('journal_mode = WAL')
  for (const migrate of migrations) migrate(db)
  mocks.getDb.mockReturnValue(db)
  mocks.libraryRoot.mockReturnValue(join(dir, 'library'))
  expect(initSearchIndex()).toBe(true)
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

/** 새 연결로 센 집계 — 캐시가 없는 참값 */
function fresh(scope: 'history' | 'library'): SearchFacets {
  const other = new Database(path)
  try {
    return searchFacets(other, scope)
  } finally {
    other.close()
  }
}

/** 생성 직후 저장 경로처럼 images 행을 넣고 색인한다 */
function addImage(artist: string, model = 'nai-diffusion-4-5-full'): number {
  const payload = JSON.stringify({ input: `1girl, artist:${artist}`, model, parameters: {} })
  const id = Number(
    db
      .prepare(
        `INSERT INTO images (file_path, kind, seed, payload_json, created_at)
         VALUES (?, 't2i', 1, ?, '2026-03-05 12:00:00')`
      )
      .run(join(dir, `${artist}-${Date.now()}.png`), payload).lastInsertRowid
  )
  indexImage(id)
  return id
}

function artists(facets: SearchFacets): Record<string, number> {
  return Object.fromEntries(facets.topArtists.map((a) => [a.value, a.count]))
}

describe('search facets cache', () => {
  it('answers a repeat open from the cache and matches a fresh count', () => {
    addImage('wlop')
    addImage('wlop')
    const first = searchFacets(db, 'history')
    expect(searchFacets(db, 'history')).toBe(first)
    expect(first).toEqual(fresh('history'))
    expect(artists(first)).toEqual({ wlop: 2 })
  })

  it('shows a newly saved image', () => {
    addImage('wlop')
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1 })
    addImage('mika_pikazo', 'nai-diffusion-4-full')
    const after = searchFacets(db, 'history')
    expect(artists(after)).toEqual({ wlop: 1, mika_pikazo: 1 })
    expect(after.models).toEqual(
      expect.arrayContaining([{ value: 'nai-diffusion-4-full', count: 1 }])
    )
    expect(after).toEqual(fresh('history'))
  })

  it('drops a deleted image', () => {
    addImage('wlop')
    const gone = addImage('mika_pikazo')
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1, mika_pikazo: 1 })
    deleteImage(gone, false)
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1 })
    expect(searchFacets(db, 'history')).toEqual(fresh('history'))
  })

  it('stays correct after a favorite toggle, which the facets do not count', () => {
    const id = addImage('wlop')
    const before = searchFacets(db, 'history')
    setImageFavorite(id, true)
    const after = searchFacets(db, 'history')
    expect(after).toEqual(fresh('history'))
    // 즐겨찾기는 meta를 바꾸지 않으므로 다시 셀 필요가 없다
    expect(after).toBe(before)
  })

  it('follows a search index reset and the re-index after it', () => {
    addImage('wlop')
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1 })
    resetSearchIndex(db)
    expect(searchFacets(db, 'history').topArtists).toEqual([])
    ensureSearchSchema(db)
    const id = db.prepare('SELECT MAX(id) FROM images').pluck().get() as number
    indexImage(id)
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1 })
  })

  it('follows a backup restore of the library', () => {
    db.prepare(
      "INSERT INTO library_images (id, name, file_path, created_at, sort_order) VALUES (2, 'old', '/old.png', '2026-08-23', 1)"
    ).run()
    db.prepare(
      `INSERT INTO library_search_meta (library_image_id, kind, model_id, seed, name_text, artist_text)
       VALUES (2, 't2i', 'nai-diffusion-4-full', 1, 'old', 'wlop')`
    ).run()
    expect(artists(searchFacets(db, 'library'))).toEqual({ wlop: 1 })

    restoreBackupDatabase({
      version: 1,
      includedTables: ['library_images'],
      tables: {
        library_images: [
          { id: 11, name: 'new', file_path: '', created_at: '2026-08-24', sort_order: 1 }
        ]
      },
      files: [
        {
          table: 'library_images',
          rowId: 11,
          column: 'file_path',
          extension: '.png',
          data: Buffer.from('png')
        }
      ]
    })
    // 복원이 옛 행을 지우면 삭제 트리거가 그 meta도 지운다
    expect(searchFacets(db, 'library').topArtists).toEqual([])
    db.prepare(
      `INSERT INTO library_search_meta (library_image_id, kind, model_id, seed, name_text, artist_text)
       VALUES (11, 't2i', 'nai-diffusion-4-full', 1, 'new', 'mika_pikazo')`
    ).run()
    expect(artists(searchFacets(db, 'library'))).toEqual({ mika_pikazo: 1 })
    expect(searchFacets(db, 'library')).toEqual(fresh('library'))
  })

  it('keeps the history and library caches apart', () => {
    addImage('wlop')
    const library = searchFacets(db, 'library')
    addImage('mika_pikazo')
    expect(searchFacets(db, 'library')).toBe(library)
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1, mika_pikazo: 1 })
  })

  it('sees writes committed by another connection', () => {
    addImage('wlop')
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1 })
    const other = new Database(path)
    other
      .prepare(
        `INSERT INTO image_search_meta (image_id, kind, model_id, seed, artist_text)
         VALUES (999, 't2i', 'nai-diffusion-4-full', 1, 'mika_pikazo')`
      )
      .run()
    other.close()
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1, mika_pikazo: 1 })
  })

  it('does not keep a count taken inside a transaction that rolls back', () => {
    addImage('wlop')
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1 })
    db.exec('BEGIN')
    addImage('mika_pikazo')
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1, mika_pikazo: 1 })
    db.exec('ROLLBACK')
    expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 1 })
  })

  it('counts again on a reopened connection', () => {
    addImage('wlop')
    const first = searchFacets(db, 'history')
    db.close()
    db = new Database(path)
    mocks.getDb.mockReturnValue(db)
    const reopened = searchFacets(db, 'history')
    expect(reopened).not.toBe(first)
    expect(reopened).toEqual(first)
  })
})

describe('search facets artist counts', () => {
  it('counts each image once per artist across repeated and mixed combinations', () => {
    const insert = db.prepare(
      `INSERT INTO image_search_meta (image_id, kind, model_id, seed, artist_text)
       VALUES (?, 't2i', 'nai-diffusion-4-full', 1, ?)`
    )
    const texts = ['wlop mika_pikazo', 'wlop mika_pikazo', 'wlop wlop', 'mika_pikazo', '', 'ask']
    texts.forEach((text, index) => insert.run(index + 1, text))
    expect(searchFacets(db, 'history').topArtists).toEqual([
      { value: 'mika_pikazo', count: 3 },
      { value: 'wlop', count: 3 },
      { value: 'ask', count: 1 }
    ])
  })

  it('keeps the top 30 artists by count, ties by name', () => {
    const insert = db.prepare(
      `INSERT INTO image_search_meta (image_id, kind, model_id, seed, artist_text)
       VALUES (?, 't2i', 'nai-diffusion-4-full', 1, ?)`
    )
    let id = 0
    for (let artist = 0; artist < 40; artist++) {
      for (let copy = 0; copy <= artist % 5; copy++) insert.run(++id, `artist_${artist} common`)
    }
    const top = searchFacets(db, 'history').topArtists
    expect(top).toHaveLength(30)
    expect(top[0]).toEqual({ value: 'common', count: id })
    for (let i = 2; i < top.length; i++) {
      const [a, b] = [top[i - 1], top[i]]
      expect(a.count > b.count || (a.count === b.count && a.value.localeCompare(b.value) < 0)).toBe(
        true
      )
    }
  })
})

describe('search facets artist index', () => {
  const hasIndex = (connection: Database.Database): boolean =>
    connection
      .prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_image_search_meta_artist'")
      .get() !== undefined

  it('is created on the first history facets, not when the search index opens', () => {
    expect(hasIndex(db)).toBe(false)
    searchFacets(db, 'library')
    expect(hasIndex(db)).toBe(false)
    searchFacets(db, 'history')
    expect(hasIndex(db)).toBe(true)
  })

  it('lets the artists be read from the index, without a sort', () => {
    searchFacets(db, 'history')
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT artist_text AS text, COUNT(*) AS rows FROM image_search_meta
         WHERE artist_text != '' GROUP BY artist_text`
      )
      .all()
      .map((row) => (row as { detail: string }).detail)
    expect(plan).toEqual([
      'SCAN image_search_meta USING COVERING INDEX idx_image_search_meta_artist'
    ])
  })

  it('counts the same when the index cannot be created', () => {
    addImage('wlop')
    addImage('mika_pikazo')
    const readonly = new Database(path, { readonly: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const facets = searchFacets(readonly, 'history')
      expect(hasIndex(readonly)).toBe(false)
      expect(warn).toHaveBeenCalled()
      expect(facets).toEqual(searchFacets(db, 'history'))
    } finally {
      warn.mockRestore()
      readonly.close()
    }
  })
})
