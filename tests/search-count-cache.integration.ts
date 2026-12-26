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
  const db = getDb()
  seed++
  const payload = JSON.stringify({
    input: prompt,
    model: 'nai-diffusion-4-5-full',
    parameters: { seed }
  })
  const id = Number(
    db
      .prepare(
        `INSERT INTO images (file_path, kind, seed, payload_json, favorite, created_at)
         VALUES (?, 't2i', ?, ?, ?, '2026-03-05 12:00:00')`
      )
      .run(join(root, `${seed}.png`), seed, payload, favorite ? 1 : 0).lastInsertRowid
  )
  indexImage(id)
  return id
}

const total = (query: string, favoritesOnly = false): number =>
  listImages(60, 0, { query, ...(favoritesOnly ? { favoritesOnly } : {}) }).total

/** listImages가 COUNT 문장을 몇 번 준비했는지 */
function countPrepares(): () => number {
  const prepare = vi.spyOn(getDb(), 'prepare')
  return () =>
    prepare.mock.calls.filter(([sql]) =>
      String(sql).startsWith('SELECT COUNT(*) FROM image_search_')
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
