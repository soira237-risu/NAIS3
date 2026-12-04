// Server entry point. The bundle aliases `electron` to ./electron-shim, so importing the desktop
// main process runs it unchanged: it migrates and opens the database in NAIS_DATA_DIR, registers
// the protocol and invoke handlers in the shim's tables, and builds the generation queue.
import '../main/index'
import { app } from './electron-shim/app'
import { runSelfCheck } from './selfcheck'

// Container stop (SIGTERM) and Ctrl+C go through the normal quit path so the database is closed
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => app.quit())
}

if (process.argv.includes('--selfcheck')) void runSelfCheck()
