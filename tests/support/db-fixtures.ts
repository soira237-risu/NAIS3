import type Database from 'better-sqlite3'

/** The EXPLAIN QUERY PLAN details of `sql`, one step per line. */
export function plan(db: Database.Database, sql: string, ...params: unknown[]): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
    .map((row) => row.detail)
    .join('\n')
}

/** Character prompt names in insertion order. */
export function characterNames(db: Database.Database): string[] {
  return db.prepare('SELECT name FROM character_prompts ORDER BY id').pluck().all() as string[]
}
