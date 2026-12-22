import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SqliteQueueStore } from '../src/main/queue/queue-store'
import type { GenerationRequest, QueueItem } from '../src/shared/types'

let dir: string
let path: string
const stores: SqliteQueueStore[] = []

function open(): SqliteQueueStore {
  const store = SqliteQueueStore.open(path)
  if (!store) throw new Error('store did not open')
  stores.push(store)
  return store
}

const item = (id: string, patch: Partial<GenerationRequest> = {}): QueueItem => ({
  id,
  state: 'pending',
  request: { prompt: `prompt ${id}`, seed: 1, ...patch } as GenerationRequest
})

function rows(sql: string): unknown[] {
  const db = new Database(path, { readonly: true })
  try {
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nais3-queue-store-'))
  path = join(dir, 'queue.db')
})
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('saved queue', () => {
  it('returns the same items in the same order without being closed first', () => {
    const items = [
      item('b', { sceneId: 3 }),
      item('a', { characterPrompts: [] }),
      item('c', { seed: 4294967295 })
    ]
    items[0].reservation = { sceneId: 3, castId: 'x' }
    open().save(items)
    expect(open().load()).toEqual(items)
  })

  it('updates an item in place and removes only what it is told to', () => {
    const store = open()
    store.save([item('a'), item('b'), item('c')])
    store.setState(['a'], 'generating')
    store.save([item('b', { seed: 9 })])
    store.remove(['c', 'unknown'])
    const loaded = open().load()
    expect(loaded.map((i) => [i.id, i.state, i.request.seed])).toEqual([
      ['a', 'generating', 1],
      ['b', 'pending', 9]
    ])
  })

  it('writes the source image of a batch once and drops it with its last item', () => {
    const store = open()
    const source = { imageBase64: 'A'.repeat(200_000), strength: 0.5, noise: 0 }
    const other = { ...source, strength: 0.6 }
    store.save([item('a', { source }), item('b', { source }), item('c', { source: other })])
    expect(rows('SELECT hash FROM sources')).toHaveLength(2)

    // Also after a restart, when the object is a new one
    const again = open()
    const loaded = again.load()
    expect(loaded.map((i) => i.request.source)).toEqual([source, source, other])
    expect(loaded[0].request.source).toBe(loaded[1].request.source)
    again.save([loaded[0]])
    expect(rows('SELECT hash FROM sources')).toHaveLength(2)

    again.remove(['a', 'c'])
    expect(rows('SELECT hash FROM sources')).toHaveLength(1)
    again.remove(['b'])
    expect(rows('SELECT hash FROM sources')).toHaveLength(0)
  })

  it.each(['damaged', 'newer'])('sets a %s file aside and starts empty', (kind) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    if (kind === 'damaged')
      writeFileSync(path, 'this is not a database, but it is long enough'.repeat(50))
    else {
      const db = new Database(path)
      db.pragma('user_version = 99')
      db.close()
    }
    const store = open()
    expect(store.load()).toEqual([])
    store.save([item('a')])
    expect(open().load()).toHaveLength(1)
    expect(readdirSync(dir)).toContain('queue.db.unreadable')
  })

  it('answers null when there is no place for the file', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    path = join(dir, 'missing', 'queue.db')
    expect(SqliteQueueStore.open(path)).toBeNull()
    expect(existsSync(join(dir, 'missing'))).toBe(false)
  })

  it('never throws, so a full disk cannot stop an image', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = open()
    store.save([item('a')])
    store.close()
    store.save([item('b')])
    store.setState(['a'], 'generating')
    store.remove(['a'])
    expect(store.load()).toEqual([])
    expect(errors).toHaveBeenCalledTimes(4)
  })
})
