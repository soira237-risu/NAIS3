import type Database from 'better-sqlite3'

/** Largest sort_order in `table` (only rows matching `where`, if given), 0 when it has none */
export function maxSortOrder(
  db: Database.Database,
  table: string,
  where?: string,
  ...params: unknown[]
): number {
  const sql = `SELECT COALESCE(MAX(sort_order), 0) AS m FROM ${table}${where ? ` WHERE ${where}` : ''}`
  return (db.prepare(sql).get(...params) as { m: number }).m
}
