import { readFileSync } from 'fs'
import { captureBackupSource } from '../../src/main/backup/repo'
import type { BackupDatabaseV1, BackupFile } from '../../src/main/backup/types'

/**
 * In-memory snapshot with every file read, so restore tests skip the .nais archive round trip.
 * Rows whose source file is missing are skipped.
 */
export function captureBackupDatabase(): {
  database: BackupDatabaseV1
  skippedFiles: number
} {
  const source = captureBackupSource()
  const sources = new Map(source.files.map((file) => [`${file.table}:${file.rowId}`, file]))
  const files: BackupFile[] = []
  const tables: BackupDatabaseV1['tables'] = {}
  let skippedFiles = 0

  for (const table of source.includedTables) {
    tables[table] = (source.tables[table] ?? []).filter((row) => {
      const file = sources.get(`${table}:${row.id}`)
      if (!file) return true
      try {
        files.push({
          table,
          rowId: file.rowId,
          column: 'file_path',
          extension: file.extension,
          data: readFileSync(file.sourcePath)
        })
        return true
      } catch {
        skippedFiles++
        return false
      }
    })
  }

  return { database: { ...source, tables, files }, skippedFiles }
}
