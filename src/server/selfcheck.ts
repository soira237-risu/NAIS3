import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from './electron-shim/app'
import {
  getProtocolHandler,
  invoke,
  listChannels,
  listPrivilegedSchemes,
  listProtocolSchemes,
  onBroadcast,
  whenHandlersRegistered
} from './electron-shim/hub'
import { closeDb, getDbPath, migrateInWorker } from '../main/db'
import migrationWorkerPath from '../main/db/migrate.worker?modulePath'
import sharp from '../main/sharp'

// Development check for the server bundle (`--selfcheck`): starts the unmodified main process
// against NAIS_DATA_DIR, then exercises the shim's channel table, event hook, protocol table and
// the three bundled workers through real handlers. Prints a report and exits 0 only if all pass.

type Check = { name: string; ok: boolean; detail: unknown }

const checks: Check[] = []

function record(name: string, ok: boolean, detail: unknown): void {
  checks.push({ name, ok, detail })
}

async function attempt(
  name: string,
  run: () => Promise<{ ok: boolean; detail: unknown }>
): Promise<void> {
  try {
    const { ok, detail } = await run()
    record(name, ok, detail)
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error))
  }
}

/** Number of `handle('<channel>', ...)` registrations in the main-process source, if present. */
function sourceHandleCount(): number | null {
  const ipcSources = join(app.getAppPath(), 'src', 'main', 'ipc')
  if (!existsSync(ipcSources)) return null
  return readdirSync(ipcSources)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => readFileSync(join(ipcSources, name), 'utf-8'))
    .reduce((count, source) => count + [...source.matchAll(/^\s*handle\(\s*'[^']+'/gm)].length, 0)
}

/** Call synchronously from the entry module, before the main process's startup turn runs. */
export function runSelfCheck(): Promise<void> {
  const dbExistedBeforeStart = existsSync(getDbPath())
  // Record what the main process reports as errors while it starts (e.g. a migration worker that
  // could not run, which it otherwise survives by migrating on the main thread)
  const startupErrors: string[] = []
  const consoleError = console.error.bind(console)
  console.error = (...args: unknown[]): void => {
    startupErrors.push(
      args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ')
    )
    consoleError(...args)
  }
  return whenHandlersRegistered().then(() => {
    console.error = consoleError
    return runChecks(dbExistedBeforeStart, startupErrors)
  })
}

async function runChecks(dbExistedBeforeStart: boolean, startupErrors: string[]): Promise<void> {
  record('startup logged no errors', startupErrors.length === 0, startupErrors)

  const channels = listChannels()
  const expected = sourceHandleCount()
  record('invoke handlers registered', expected === null || channels.length === expected, {
    registered: channels.length,
    handleCallsInSource: expected
  })

  await attempt('db:status', async () => {
    const result = (await invoke('db:status', [])) as { version: number; path: string }
    return {
      ok: result.path === getDbPath() && existsSync(result.path) && result.version > 0,
      detail: { ...result, dbExistedBeforeStart }
    }
  })

  await attempt('app:version', async () => {
    const result = (await invoke('app:version', [])) as { version: string }
    return { ok: /^\d+\.\d+\.\d+/.test(result.version), detail: result }
  })

  await attempt('broadcast reaches subscribers (queue:cancel -> queue:changed)', async () => {
    const seen: string[] = []
    const unsubscribe = onBroadcast((channel) => seen.push(channel))
    try {
      await invoke('queue:cancel', [{ ids: [] }])
    } finally {
      unsubscribe()
    }
    return { ok: seen.includes('queue:changed'), detail: seen }
  })

  await attempt('protocol nais-image registered', async () => {
    const handler = getProtocolHandler('nais-image')
    if (!handler) return { ok: false, detail: listProtocolSchemes() }
    const outside = await handler(
      new Request(`nais-image://local/?path=${encodeURIComponent(join(getDbPath()))}`)
    )
    const missingThumb = await handler(new Request('nais-image://local/?thumb=999999999'))
    return {
      ok: outside.status === 403 && missingThumb.status === 404,
      detail: {
        schemes: listProtocolSchemes(),
        privileged: listPrivilegedSchemes(),
        pathOutsideImagesRoot: outside.status,
        unknownThumbnail: missingThumb.status
      }
    }
  })

  await attempt('migration worker (bundled) runs', async () => {
    const ranInWorker = await migrateInWorker(migrationWorkerPath)
    return { ok: ranInWorker, detail: { worker: migrationWorkerPath, ranInWorker } }
  })

  await attempt('tags worker via tags:search', async () => {
    const result = (await invoke('tags:search', [{ query: 'blue', limit: 3 }])) as {
      items: { tag: string }[]
    }
    return { ok: result.items.length > 0, detail: result.items }
  })

  await attempt('qwen tokenizer worker via tokens:count', async () => {
    const result = (await invoke('tokens:count', [
      { texts: ['1girl, blue sky'], model: 'nai-diffusion-5-full' }
    ])) as { counts: number[] }
    return { ok: result.counts.length === 1 && result.counts[0] > 0, detail: result }
  })

  await attempt('sharp loads from the bundle', async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#336699' }
    })
      .png()
      .toBuffer()
    const meta = await sharp(png).resize(4, 4).webp().toBuffer({ resolveWithObject: true })
    return {
      ok: meta.info.format === 'webp' && meta.info.width === 4,
      detail: { format: meta.info.format, width: meta.info.width, vips: sharp.versions.vips }
    }
  })

  for (const check of checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}: ${JSON.stringify(check.detail)}`)
  }
  const failed = checks.filter((check) => !check.ok).length
  console.log(`selfcheck: ${checks.length - failed}/${checks.length} passed`)
  closeDb()
  app.exit(failed === 0 ? 0 : 1)
}
