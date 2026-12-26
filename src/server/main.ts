// Server entry point. The bundle aliases `electron` to ./electron-shim, so importing the desktop
// main process runs it unchanged: it migrates and opens the database in NAIS_DATA_DIR, registers
// the protocol and invoke handlers in the shim's tables, and builds the generation queue.
// Once the handlers are registered (which happens only after the database opened), the HTTP
// transport starts serving the web client.
import '../main/index'
import { currentQueueStatus, finishCurrentImage } from '../main/queue/active-queue'
import { app } from './electron-shim/app'
import { whenHandlersRegistered } from './electron-shim/hub'
import { readServerConfig } from './http/config'
import { createNaisHttpServer, type NaisHttpServer } from './http/server'
import { runSelfCheck } from './selfcheck'

/**
 * An image NovelAI is making is already paid, so a stop waits for it. Normal images take well
 * under this; `stop_grace_period` in deploy/docker-compose.yml must be longer.
 */
const FINISH_IMAGE_TIMEOUT_MS = 45_000

let http: NaisHttpServer | undefined

async function startHttp(): Promise<void> {
  await whenHandlersRegistered()
  const config = readServerConfig(process.env, app.getAppPath())
  const server = createNaisHttpServer({
    staticDir: config.staticDir,
    allowedHosts: config.allowedHosts,
    tempDir: app.getPath('temp'),
    uploadLimit: config.uploadLimit,
    queueStatus: currentQueueStatus
  })
  http = server
  const address = await server.listen(config.port, config.host)
  const shown = address.family === 'IPv6' ? `[${address.address}]` : address.address
  console.info(`NAIS3 server: listening on http://${shown}:${address.port}`)
  console.info(`NAIS3 server: web client from ${config.staticDir}`)
  if (config.allowedHosts) {
    console.info(`NAIS3 server: accepting Host ${config.allowedHosts.join(', ')}`)
  }
}

/**
 * Ends event streams, stops accepting requests and waits briefly for the ones in flight. Before a
 * restart the clients are told first, so they wait for the new process instead of retrying blind.
 */
async function stopHttp(restarting: boolean): Promise<void> {
  const server = http
  http = undefined
  if (!server) return
  if (restarting) server.announceRestart()
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 3000).unref())
  await Promise.race([server.close(), timeout])
  server.server.closeAllConnections()
}

/**
 * Lets the image in progress finish while the clients still see it, then stops HTTP and quits
 * (before-quit/will-quit/quit: the main process closes the DB). The rest of the queue is saved.
 */
function shutdown(): void {
  void finishCurrentImage(FINISH_IMAGE_TIMEOUT_MS)
    .then(() => stopHttp(false))
    .finally(() => app.quit())
}

// app.exit() skips the quit events (the restart after a backup restore uses it; the DB is
// already closed there), so HTTP is stopped from the exit hook as well
app.onExit(({ relaunch }) => stopHttp(relaunch))

// Container stop (SIGTERM) and Ctrl+C go through the normal quit path so the database is closed
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, shutdown)
}

if (process.argv.includes('--selfcheck')) {
  void runSelfCheck()
} else {
  startHttp().catch((error: unknown) => {
    console.error('NAIS3 server: could not start HTTP:', error)
    // Exit non-zero so the supervisor sees the failure
    app.noteErrorShown()
    app.quit()
  })
}
