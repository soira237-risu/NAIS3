import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Development: builds the server bundle and runs it in Electron's Node mode on NAIS_PORT (default
// 8585) — as scripts/run-server.mjs does, but as a direct child so stopping this script stops it —
// and runs the web client's Vite dev server on port 5273, which proxies /api, /media and /healthz
// to it. Open http://127.0.0.1:5273.
//
// NAIS_DATA_DIR is required: point it at a development workspace, never at real data.
// Server code changes need a restart; client changes reload in place.
const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const vite = join(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js')
const electron = require('electron')

if (!process.env.NAIS_DATA_DIR) {
  console.error('Set NAIS_DATA_DIR to a development data directory (it is created if missing).')
  process.exit(1)
}
const port = process.env.NAIS_PORT || '8585'
const env = {
  ...process.env,
  NAIS_PORT: port,
  NAIS_DEV_SERVER_URL: process.env.NAIS_DEV_SERVER_URL || `http://127.0.0.1:${port}`
}

const build = spawnSync(process.execPath, [vite, 'build', '--config', 'vite.server.config.ts'], {
  cwd: root,
  env,
  stdio: 'inherit'
})
if (build.status !== 0) process.exit(build.status ?? 1)

const children = [
  spawn(electron, ['out/server/index.js'], {
    cwd: root,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit'
  }),
  spawn(process.execPath, [vite, '--config', 'vite.server-client.config.ts'], {
    cwd: root,
    env,
    stdio: 'inherit'
  })
]

let stopping = false
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function stop(code) {
  if (stopping) return
  stopping = true
  for (const child of children) if (child.exitCode === null) child.kill()
  process.exitCode = code
}
for (const child of children) child.on('exit', (code) => stop(code ?? 1))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0))
