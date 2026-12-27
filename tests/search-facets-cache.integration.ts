import Database from 'better-sqlite3'
import { mkdtempSync, rmSync, statSync } from 'fs'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { build } from 'vite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
import {
  indexImage,
  initSearchIndex,
  setFacetIndexWorker,
  startFacetIndexBuild,
  startSearchBackfill,
  stopFacetIndexBuild
} from '../src/main/search/indexer'
import { searchFacets } from '../src/main/search/query'
import { buildFacetIndex, ensureSearchSchema, resetSearchIndex } from '../src/main/search/schema'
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
  /** 인덱스가 생기기 전 버전에서 색인을 채운 DB */
  const olderDatabase = (): void => {
    db.exec('DROP INDEX idx_image_search_meta_artist')
    addImage('wlop')
    addImage('wlop, artist:mika_pikazo')
    addImage('mika_pikazo')
  }
  const plan = (): string[] =>
    db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT artist_text AS text, COUNT(*) AS rows FROM image_search_meta
         WHERE artist_text != '' GROUP BY artist_text`
      )
      .all()
      .map((row) => (row as { detail: string }).detail)

  it('is created with the search schema while the meta table is empty, and kept by a reset', () => {
    expect(hasIndex(db)).toBe(true)
    addImage('wlop')
    resetSearchIndex(db)
    expect(hasIndex(db)).toBe(true)
  })

  it('lets the artists be read from the index, without a sort', () => {
    expect(plan()).toEqual([
      'SCAN image_search_meta USING COVERING INDEX idx_image_search_meta_artist'
    ])
  })

  it('is not built on the main thread for a filled meta, by the schema or by the facets', () => {
    olderDatabase()
    ensureSearchSchema(db)
    expect(hasIndex(db)).toBe(false)
    const facets = searchFacets(db, 'history')
    expect(hasIndex(db)).toBe(false)
    expect(artists(facets)).toEqual({ wlop: 2, mika_pikazo: 2 })
  })

  it('is created when a search index revision change empties the meta', () => {
    olderDatabase()
    db.prepare("UPDATE search_index_state SET value = '0' WHERE key = 'revision'").run()
    ensureSearchSchema(db)
    expect(db.prepare('SELECT COUNT(*) FROM image_search_meta').pluck().get()).toBe(0)
    expect(hasIndex(db)).toBe(true)
  })

  it('counts the same without the index', () => {
    addImage('wlop')
    addImage('wlop, artist:mika_pikazo')
    const withIndex = searchFacets(db, 'history')
    db.exec('DROP INDEX idx_image_search_meta_artist')
    const readonly = new Database(path, { readonly: true })
    try {
      expect(searchFacets(readonly, 'history')).toEqual(withIndex)
    } finally {
      readonly.close()
    }
  })

  it('is built by another connection while the main one keeps its cached facets correct', () => {
    olderDatabase()
    const before = searchFacets(db, 'history')
    expect(buildFacetIndex(path)).toBe(true)
    expect(buildFacetIndex(path)).toBe(false)
    expect(hasIndex(db)).toBe(true)
    expect(plan()).toEqual([
      'SCAN image_search_meta USING COVERING INDEX idx_image_search_meta_artist'
    ])
    // 다른 연결의 커밋이라 한 번 다시 센다 — 값은 같다
    const after = searchFacets(db, 'history')
    expect(after).not.toBe(before)
    expect(after).toEqual(before)
  })

  describe('worker', () => {
    let bundle: string

    // The app loads the worker from the electron-vite build; bundle the same entry for Node here.
    beforeAll(async () => {
      bundle = mkdtempSync(join(tmpdir(), 'nais3-facet-index-worker-'))
      await build({
        configFile: false,
        logLevel: 'silent',
        build: {
          ssr: resolve('src/main/search/facet-index.worker.ts'),
          outDir: bundle,
          rollupOptions: {
            output: {
              format: 'cjs',
              entryFileNames: 'facet-index.worker.cjs',
              paths: {
                'better-sqlite3': createRequire(import.meta.url).resolve('better-sqlite3')
              }
            }
          }
        }
      })
      setFacetIndexWorker(join(bundle, 'facet-index.worker.cjs'))
    }, 60_000)

    afterEach(() => stopFacetIndexBuild())

    afterAll(() => {
      setFacetIndexWorker(null)
      rmSync(bundle, { recursive: true, force: true })
    })

    const waitFor = async (done: () => boolean): Promise<void> => {
      for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 25))
    }

    it('builds it after the backfill on an older database', async () => {
      olderDatabase()
      const before = searchFacets(db, 'history')
      startSearchBackfill()
      await waitFor(() => hasIndex(db))
      expect(hasIndex(db)).toBe(true)
      expect(searchFacets(db, 'history')).toEqual(before)
    })

    it('starts no worker when the index exists or one is running', () => {
      expect(startFacetIndexBuild()).toBe(false)
      db.exec('DROP INDEX idx_image_search_meta_artist')
      expect(startFacetIndexBuild()).toBe(true)
      expect(startFacetIndexBuild()).toBe(false)
    })

    it('lets the database file be checkpointed once stopped (backup restore)', async () => {
      olderDatabase()
      expect(startFacetIndexBuild()).toBe(true)
      await stopFacetIndexBuild()
      const [checkpoint] = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
      expect(checkpoint.busy).toBe(0)
      expect(statSync(`${path}-wal`).size).toBe(0)
      // 끊겼으면 다음 백필 뒤에 다시 만든다
      startFacetIndexBuild()
      await waitFor(() => hasIndex(db))
      expect(hasIndex(db)).toBe(true)
    })

    it('waits while the generation queue runs', async () => {
      olderDatabase()
      let busy = true
      setFacetIndexWorker(join(bundle, 'facet-index.worker.cjs'), { busy: () => busy })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        expect(startFacetIndexBuild()).toBe(false)
        vi.advanceTimersByTime(30_000)
        expect(hasIndex(db)).toBe(false)
        busy = false
        vi.advanceTimersByTime(30_000)
      } finally {
        vi.useRealTimers()
        setFacetIndexWorker(join(bundle, 'facet-index.worker.cjs'))
      }
      await waitFor(() => hasIndex(db))
      expect(hasIndex(db)).toBe(true)
    })

    it('leaves the facets counted without it when it cannot be built', async () => {
      olderDatabase()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      setFacetIndexWorker(join(bundle, 'missing.cjs'))
      try {
        startFacetIndexBuild()
        await waitFor(() => warn.mock.calls.length > 0)
        expect(warn).toHaveBeenCalled()
        expect(hasIndex(db)).toBe(false)
        expect(artists(searchFacets(db, 'history'))).toEqual({ wlop: 2, mika_pikazo: 2 })
      } finally {
        setFacetIndexWorker(join(bundle, 'facet-index.worker.cjs'))
        warn.mockRestore()
      }
    })
  })
})
