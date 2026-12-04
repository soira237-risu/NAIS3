import Database from 'better-sqlite3'

// Writes a compacted copy of a SQLite database, the way the app's own snapshots are made
// (VACUUM INTO, src/main/db/index.ts). Run in Electron's Node mode, which loads the better-sqlite3
// binary `pnpm install` built for Electron:
//   ELECTRON_RUN_AS_NODE=1 electron tests/support/sqlite-snapshot.mjs <database> <copy>

const [source, target] = process.argv.slice(2)
if (!source || !target) {
  console.error('usage: sqlite-snapshot.mjs <database> <copy>')
  process.exit(2)
}
const database = new Database(source, { fileMustExist: true })
try {
  database.prepare('VACUUM INTO ?').run(target)
} finally {
  database.close()
}
