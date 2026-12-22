import Database from 'better-sqlite3'
import { createHash } from 'crypto'
import { existsSync, renameSync } from 'fs'
import type { GenerationRequest, QueueItem, QueueItemState } from '../../shared/types'

/**
 * Where the queue keeps its unfinished items, so a restart, a crash or an update does not lose
 * them. Finished items are not kept: their image is in the history.
 *
 * It is a database of its own (queue.db) rather than a table of nais3.db: the schema version of
 * nais3.db belongs to the upstream project, and a workspace backup must not bring an old queue back.
 *
 * No method throws. Losing the saved queue is bad, losing the image being made over it is worse.
 */
export interface QueueStore {
  /** Adds items at the end, or updates the ones already saved without moving them */
  save(items: readonly QueueItem[]): void
  setState(ids: readonly string[], state: QueueItemState): void
  remove(ids: readonly string[]): void
}

const SCHEMA_VERSION = 1
const SCHEMA = `
  CREATE TABLE items (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    request TEXT NOT NULL,
    reservation TEXT,
    source TEXT
  );
  CREATE TABLE sources (hash TEXT PRIMARY KEY, data TEXT NOT NULL);
`

interface ItemRow {
  id: string
  state: QueueItemState
  request: string
  reservation: string | null
  source: string | null
}

type Source = NonNullable<GenerationRequest['source']>

export class SqliteQueueStore implements QueueStore {
  /** A batch shares one i2i source of several MB; it is hashed and written once */
  private readonly hashes = new WeakMap<Source, string>()

  private constructor(private readonly db: Database.Database) {}

  /** Null when the file cannot be used at all; the queue then works without being saved */
  static open(path: string): SqliteQueueStore | null {
    try {
      return new SqliteQueueStore(openDatabase(path))
    } catch (error) {
      console.error('Saved queue could not be opened:', error)
    }
    if (!existsSync(path)) return null
    try {
      // Unreadable or from a newer version: set it aside instead of deleting it
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(path + suffix)) renameSync(path + suffix, `${path}.unreadable${suffix}`)
      }
      return new SqliteQueueStore(openDatabase(path))
    } catch (error) {
      console.error('Queue will not be saved:', error)
      return null
    }
  }

  /** The saved items in queue order, in the state they had when the process ended */
  load(): QueueItem[] {
    return (
      this.attempt('read', () => {
        const rows = this.db
          .prepare('SELECT id, state, request, reservation, source FROM items ORDER BY seq')
          .all() as ItemRow[]
        const sources = new Map<string, Source>()
        for (const { hash, data } of this.db.prepare('SELECT hash, data FROM sources').all() as {
          hash: string
          data: string
        }[]) {
          const source = JSON.parse(data) as Source
          this.hashes.set(source, hash)
          sources.set(hash, source)
        }
        return rows.map((row): QueueItem => {
          const request = JSON.parse(row.request) as GenerationRequest
          if (row.source) request.source = sources.get(row.source)
          return {
            id: row.id,
            state: row.state,
            request,
            ...(row.reservation ? { reservation: JSON.parse(row.reservation) } : {})
          }
        })
      }) ?? []
    )
  }

  save(items: readonly QueueItem[]): void {
    if (items.length === 0) return
    this.attempt('write', () => {
      const addSource = this.db.prepare('INSERT OR IGNORE INTO sources (hash, data) VALUES (?, ?)')
      const upsert = this.db.prepare(
        `INSERT INTO items (id, state, request, reservation, source) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET state = excluded.state, request = excluded.request,
           reservation = excluded.reservation, source = excluded.source`
      )
      const written = new Set<string>()
      this.db.transaction(() => {
        for (const { id, state, request, reservation } of items) {
          const { source, ...rest } = request
          let hash: string | null = null
          if (source) {
            hash = this.hashOf(source)
            if (!written.has(hash)) addSource.run(hash, JSON.stringify(source))
            written.add(hash)
          }
          upsert.run(
            id,
            state,
            JSON.stringify(rest),
            reservation ? JSON.stringify(reservation) : null,
            hash
          )
        }
      })()
    })
  }

  setState(ids: readonly string[], state: QueueItemState): void {
    if (ids.length === 0) return
    this.attempt('write', () => {
      const update = this.db.prepare('UPDATE items SET state = ? WHERE id = ?')
      this.db.transaction(() => {
        for (const id of ids) update.run(state, id)
      })()
    })
  }

  remove(ids: readonly string[]): void {
    if (ids.length === 0) return
    this.attempt('write', () => {
      const del = this.db.prepare('DELETE FROM items WHERE id = ?')
      this.db.transaction(() => {
        for (const id of ids) del.run(id)
        this.db.exec(
          'DELETE FROM sources WHERE hash NOT IN (SELECT source FROM items WHERE source IS NOT NULL)'
        )
      })()
    })
  }

  close(): void {
    this.attempt('close', () => this.db.close())
  }

  private hashOf(source: Source): string {
    let hash = this.hashes.get(source)
    if (!hash) {
      hash = createHash('sha256').update(JSON.stringify(source)).digest('hex')
      this.hashes.set(source, hash)
    }
    return hash
  }

  private attempt<T>(what: string, run: () => T): T | undefined {
    try {
      return run()
    } catch (error) {
      console.error(`Saved queue: ${what} failed:`, error)
      return undefined
    }
  }
}

function openDatabase(path: string): Database.Database {
  const db = new Database(path)
  try {
    db.pragma('journal_mode = WAL')
    // Two small commits per image: worth it, so a power cut cannot bring a sent item back as unsent
    db.pragma('synchronous = FULL')
    db.pragma('journal_size_limit = 4194304')
    const version = db.pragma('user_version', { simple: true })
    if (version === 0) {
      db.transaction(() => {
        db.exec(SCHEMA)
        db.pragma(`user_version = ${SCHEMA_VERSION}`)
      })()
    } else if (version !== SCHEMA_VERSION) {
      throw new Error(`queue.db has version ${String(version)}, expected ${SCHEMA_VERSION}`)
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
