import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Run the server bundle (out/server/index.js, from `pnpm run build:server`) in Electron's Node
// mode, so it loads the same better-sqlite3 binary that `pnpm install` built for Electron.
// Docker images run the bundle on plain Node with Node-ABI native modules instead.
//
// NAIS_DATA_DIR selects the workspace. With --selfcheck and no NAIS_DATA_DIR, a new empty
// directory under the system temp folder is used, so a check never touches existing data.
//
// --preload <module> loads a module into the server process before the bundle (`--import`),
// e.g. the fake NovelAI that tests use: --preload tests/support/fake-nai.mjs
const require = createRequire(import.meta.url)
const electron = require('electron')
const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }

const runtimeArgs = []
for (let index = args.indexOf('--preload'); index >= 0; index = args.indexOf('--preload')) {
  const module = args[index + 1]
  if (!module) {
    console.error('--preload needs a module path.')
    process.exit(1)
  }
  runtimeArgs.push('--import', pathToFileURL(resolve(module)).href)
  args.splice(index, 2)
}

if (!env.NAIS_DATA_DIR) {
  if (!args.includes('--selfcheck')) {
    console.error('Set NAIS_DATA_DIR to the server data directory.')
    process.exit(1)
  }
  env.NAIS_DATA_DIR = mkdtempSync(join(tmpdir(), 'nais3-server-'))
  console.log(`NAIS_DATA_DIR=${env.NAIS_DATA_DIR}`)
}

const result = spawnSync(electron, [...runtimeArgs, 'out/server/index.js', ...args], {
  cwd: root,
  env,
  stdio: 'inherit'
})
if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
