/* eslint-disable @typescript-eslint/no-empty-function -- Electron calls with nothing to do on a server are deliberate no-ops */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// `app` for the server. Paths come from NAIS_DATA_DIR so a server never falls back to a desktop
// profile directory; the process lives until quit() or exit(), as an Electron app does.

type PathName =
  | 'home'
  | 'appData'
  | 'userData'
  | 'sessionData'
  | 'temp'
  | 'exe'
  | 'module'
  | 'pictures'
  | 'logs'
  | 'crashDumps'

function dataDir(): string {
  const dir = process.env['NAIS_DATA_DIR']?.trim()
  if (!dir) throw new Error('NAIS_DATA_DIR is not set; the server needs a data directory')
  return resolve(dir)
}

/**
 * Directory that contains `resources/` and `package.json`. The bundle is written to `out/server/`,
 * so by default this is two levels above it — the same place `app.getAppPath()` points to in a
 * development Electron run. NAIS_APP_PATH overrides it.
 */
function defaultAppPath(): string {
  const override = process.env['NAIS_APP_PATH']?.trim()
  return override ? resolve(override) : resolve(__dirname, '..', '..')
}

const defaultPaths: Record<PathName, () => string> = {
  home: () => homedir(),
  appData: () => dataDir(),
  userData: () => join(dataDir(), 'app'),
  sessionData: () => join(dataDir(), 'app'),
  temp: () => join(dataDir(), 'tmp'),
  exe: () => process.execPath,
  module: () => process.execPath,
  pictures: () => join(dataDir(), 'pictures'),
  logs: () => join(dataDir(), 'app', 'logs'),
  crashDumps: () => join(dataDir(), 'app', 'crashes')
}

interface QuitEvent {
  preventDefault(): void
  readonly defaultPrevented: boolean
}

function quitEvent(): QuitEvent {
  let prevented = false
  return {
    preventDefault: () => {
      prevented = true
    },
    get defaultPrevented() {
      return prevented
    }
  }
}

class ServerApp extends EventEmitter {
  readonly isPackaged = false
  // macOS dock API — absent, as on other platforms
  readonly dock = undefined

  private name = 'NAIS3'
  private version: string | undefined
  private readonly overrides = new Map<string, string>()
  private ready = false
  private readonly readyPromise: Promise<void>
  private keepAlive: NodeJS.Timeout | undefined
  private quitting = false
  private relaunchRequested = false
  private fatalErrorShown = false
  private exiting = false
  private readonly exitHooks = new Set<ExitHook>()

  constructor() {
    super()
    this.readyPromise = new Promise((resolveReady) => {
      // Electron fires 'ready' after the main script's first turn; listeners added at top level see it
      setImmediate(() => {
        this.ready = true
        // An Electron app keeps running until it quits, even with nothing scheduled
        this.keepAlive = setInterval(() => {}, 1 << 30)
        this.emit('ready', {}, {})
        resolveReady()
      })
    })
  }

  whenReady(): Promise<void> {
    return this.readyPromise
  }

  isReady(): boolean {
    return this.ready
  }

  setName(name: string): void {
    this.name = name
  }

  getName(): string {
    return this.name
  }

  getVersion(): string {
    if (this.version === undefined) {
      const pkg = JSON.parse(readFileSync(join(this.getAppPath(), 'package.json'), 'utf-8')) as {
        version?: unknown
      }
      if (typeof pkg.version !== 'string') throw new Error('package.json has no version')
      this.version = pkg.version
    }
    return this.version
  }

  getLocale(): string {
    return process.env['NAIS_LOCALE']?.trim() || 'ko'
  }

  getAppPath(): string {
    return defaultAppPath()
  }

  getPath(name: string): string {
    const override = this.overrides.get(name)
    if (override) return override
    const path = defaultPaths[name as PathName]
    if (!path) throw new Error(`Failed to get '${name}' path: not available on the server`)
    return path()
  }

  setPath(name: string, path: string): void {
    this.overrides.set(name, resolve(path))
  }

  // One server process per data directory is the deployment's job (one container), not a lock's
  requestSingleInstanceLock(): boolean {
    return true
  }

  hasSingleInstanceLock(): boolean {
    return true
  }

  releaseSingleInstanceLock(): void {}

  setAppUserModelId(): void {}

  focus(): void {}

  /**
   * Called by dialog.showErrorBox. The main process shows an error box only before giving up (it
   * then quits), so on the server, where nobody sees the box, the quit that follows exits non-zero.
   */
  noteErrorShown(): void {
    this.fatalErrorShown = true
  }

  /** Restart is left to the supervisor (the container's restart policy, or the developer). */
  relaunch(): void {
    this.relaunchRequested = true
  }

  /** Same order as Electron: before-quit (cancellable), will-quit (cancellable), quit, exit. */
  quit(): void {
    if (this.quitting) return
    this.quitting = true
    setImmediate(() => {
      const beforeQuit = quitEvent()
      this.emit('before-quit', beforeQuit)
      const willQuit = quitEvent()
      if (!beforeQuit.defaultPrevented) this.emit('will-quit', willQuit)
      if (beforeQuit.defaultPrevented || willQuit.defaultPrevented) {
        this.quitting = false
        return
      }
      const code = this.fatalErrorShown ? 1 : 0
      this.emit('quit', quitEvent(), code)
      this.exit(code)
    })
  }

  /**
   * Server-only: work that must finish before the process exits — the HTTP transport answers the
   * requests in flight and ends the event streams (telling clients when a restart follows).
   * Electron's exit() has nothing like it because closing the window does that job there.
   */
  onExit(hook: ExitHook): () => void {
    this.exitHooks.add(hook)
    return () => {
      this.exitHooks.delete(hook)
    }
  }

  /** Whether relaunch() was called; the process exits with 0 and the supervisor restarts it. */
  isRelaunchRequested(): boolean {
    return this.relaunchRequested
  }

  /**
   * Exits without quit events, like Electron's app.exit(), after the exit hooks (bounded by
   * EXIT_HOOK_TIMEOUT_MS). Later calls while exiting are ignored, so the first code wins.
   */
  exit(code = 0): void {
    if (this.exiting) return
    this.exiting = true
    if (this.keepAlive) clearInterval(this.keepAlive)
    const relaunch = this.relaunchRequested
    if (relaunch) {
      console.info('NAIS3 server: restart requested; exiting so the supervisor can start it again')
    }
    const hooks = [...this.exitHooks].map((hook) =>
      Promise.resolve()
        .then(() => hook({ code, relaunch }))
        .catch((error: unknown) => console.error('NAIS3 server: exit hook failed:', error))
    )
    const timeout = new Promise<void>((resolveTimeout) =>
      setTimeout(resolveTimeout, EXIT_HOOK_TIMEOUT_MS).unref()
    )
    void Promise.race([Promise.all(hooks), timeout]).then(() => finishExit(code, relaunch))
  }
}

export interface ExitInfo {
  code: number
  /** relaunch() was called first: a supervisor is expected to start the server again */
  relaunch: boolean
}

export type ExitHook = (info: ExitInfo) => void | Promise<void>

/** Longest wait for exit hooks; a stuck client connection must not keep a restart from happening. */
const EXIT_HOOK_TIMEOUT_MS = 5000

/**
 * A parent that started the server with an IPC channel (scripts/run-server.mjs) is told that the
 * exit is a restart, so it can start the server again as a container's restart policy does.
 */
function finishExit(code: number, relaunch: boolean): void {
  if (relaunch && typeof process.send === 'function' && process.connected) {
    let done = false
    const exitNow = (): void => {
      if (done) return
      done = true
      process.exit(code)
    }
    setTimeout(exitNow, 1000).unref()
    process.send({ type: 'nais:relaunch' }, undefined, {}, exitNow)
    return
  }
  process.exit(code)
}

export const app = new ServerApp()
