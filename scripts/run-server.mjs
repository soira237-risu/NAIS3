import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Run the server bundle (out/server/index.js, from `pnpm run build:server`) in Electron's Node
// mode, so it loads the same better-sqlite3 binary that `pnpm install` built for Electron.
// Docker images run the bundle on plain Node with Node-ABI native modules instead.
//
// NAIS_DATA_DIR selects the workspace. With --selfcheck and no NAIS_DATA_DIR, a new empty
// directory under the system temp folder is used, so a check never touches existing data.
const require = createRequire(import.meta.url)
const electron = require('electron')
const args = process.argv.slice(2)
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }

if (!env.NAIS_DATA_DIR) {
  if (!args.includes('--selfcheck')) {
    console.error('Set NAIS_DATA_DIR to the server data directory.')
    process.exit(1)
  }
  env.NAIS_DATA_DIR = mkdtempSync(join(tmpdir(), 'nais3-server-'))
  console.log(`NAIS_DATA_DIR=${env.NAIS_DATA_DIR}`)
}

const result = spawnSync(electron, ['out/server/index.js', ...args], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  env,
  stdio: 'inherit'
})
if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
