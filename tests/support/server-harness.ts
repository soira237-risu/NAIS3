import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll } from 'vitest'
import type { GenerationRequest } from '../../src/shared/types'

// Runs the built server bundle (out/server/index.js) as its own process, the way
// scripts/run-server.mjs does: Electron's Node mode, so it loads the better-sqlite3 binary that
// `pnpm install` built for Electron. The fake NovelAI (tests/support/fake-nai.mjs) is preloaded
// into it, and everything else goes through HTTP only.

const root = resolve(__dirname, '../..')
const SERVER_BUNDLE = join(root, 'out', 'server', 'index.js')
const FAKE_NAI = pathToFileURL(join(root, 'tests', 'support', 'fake-nai.mjs')).href
/** The Electron binary; with ELECTRON_RUN_AS_NODE=1 it runs as Node with the app's native modules. */
export const ELECTRON = createRequire(join(root, 'package.json'))('electron') as unknown as string

export interface RunningServer {
  base: string
  /** The fake NovelAI's control server */
  control: string
  pid: number
  output(): string
  /** Stops the process (SIGTERM; a hard kill on Windows) and waits for it to exit. */
  stop(): Promise<void>
  exited(): boolean
  /** Resolves with the exit code once the process has exited by itself (or was stopped). */
  waitForExit(): Promise<number | null>
  /** Writes a line to the process's stdin (only with `stdin: true`). */
  send(line: string): void
}

export interface StartOptions {
  timeoutMs?: number
  /** Added to (or, when undefined, removed from) the server's environment */
  env?: Record<string, string | undefined>
  /** More modules to preload (`--import`), after the fake NovelAI */
  preload?: string[]
  /** Keep stdin open for send() */
  stdin?: boolean
}

export async function startServer(
  dataDir: string,
  options: StartOptions = {}
): Promise<RunningServer> {
  const timeoutMs = options.timeoutMs ?? 30_000
  if (!existsSync(SERVER_BUNDLE)) {
    throw new Error(`${SERVER_BUNDLE} is missing — run \`pnpm run build:server\` first`)
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NAIS_DATA_DIR: dataDir,
    NAIS_PORT: '0',
    NAIS_HOST: '127.0.0.1',
    // No web client is needed for API tests
    NAIS_STATIC_DIR: join(dataDir, 'no-client')
  }
  // Only what a test passes reaches the server (a developer's own key must not leak in)
  delete env['NAIS_SECRET_KEY']
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const preloads = [FAKE_NAI, ...(options.preload ?? []).map((path) => pathToFileURL(path).href)]
  const child: ChildProcess = spawn(
    ELECTRON,
    [...preloads.flatMap((module) => ['--import', module]), SERVER_BUNDLE],
    {
      cwd: root,
      env,
      stdio: [options.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe']
    }
  )
  let log = ''
  let exitCode: number | null | undefined
  const exit = new Promise<void>((resolveExit) =>
    child.once('exit', (code) => {
      exitCode = code
      resolveExit()
    })
  )
  const ready = new Promise<{ base: string; control: string }>((resolveReady, reject) => {
    let base: string | undefined
    let control: string | undefined
    const timer = setTimeout(
      () => reject(new Error(`server did not start in ${timeoutMs} ms:\n${log}`)),
      timeoutMs
    )
    const onData = (data: Buffer): void => {
      log += data.toString()
      base ??= /listening on (http:\/\/[^\s]+)/.exec(log)?.[1]
      control ??= /\[fake-nai\] control (http:\/\/[^\s]+)/.exec(log)?.[1]
      if (base && control) {
        clearTimeout(timer)
        resolveReady({ base, control })
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    void exit.then(() => {
      clearTimeout(timer)
      reject(new Error(`server exited (${exitCode}) before it was ready:\n${log}`))
    })
  })
  const { base, control } = await ready
  return {
    base,
    control,
    pid: child.pid ?? -1,
    output: () => log,
    exited: () => exitCode !== undefined,
    async stop() {
      if (exitCode === undefined) child.kill('SIGTERM')
      await exit
    },
    async waitForExit() {
      await exit
      return exitCode ?? null
    },
    send(line) {
      if (!child.stdin) throw new Error('started without stdin: true')
      child.stdin.write(`${line}
`)
    }
  }
}

/** Calls an IPC channel over HTTP. `onBody` sees every response body, errors included. */
export async function invoke<T = unknown>(
  base: string,
  channel: string,
  request?: unknown,
  onBody?: (text: string) => void
): Promise<T> {
  const response = await fetch(`${base}/api/invoke/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: request === undefined ? '' : JSON.stringify(request)
  })
  const text = await response.text()
  onBody?.(text)
  const body = JSON.parse(text) as { result?: T; error?: string }
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
  return body.result as T
}

/** Returns a maker of fresh temp data directories, all removed after the file's tests. */
export function tempDataDirs(prefix: string): () => string {
  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  return () => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }
}

/** A V5 Curated 832×1216 request; tests set the prompt, seed and whatever else they need. */
export function generationRequest(patch: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    prompt: '',
    negativePrompt: '',
    model: 'nai-diffusion-5-curated',
    width: 832,
    height: 1216,
    steps: 23,
    cfgScale: 7,
    cfgRescale: 0,
    sampler: 'k_euler_ancestral',
    noiseSchedule: 'karras',
    seed: 0,
    variety: false,
    qualityToggle: true,
    ucPreset: 0,
    characterPrompts: [],
    useCoords: false,
    ...patch
  }
}

export interface ServerEvent {
  channel: string
  data: unknown
  at: number
}

/** A server-sent event stream read with fetch (what the browser's EventSource does). */
export class EventLog {
  readonly events: ServerEvent[] = []
  private readonly controller = new AbortController()
  private waiters: Array<() => void> = []
  private reading: Promise<void> = Promise.resolve()

  /** `query` is added to the stream's address as it is (e.g. `previews=pull`) */
  static async open(base: string, clientId = 'harness', query = ''): Promise<EventLog> {
    const log = new EventLog()
    const response = await fetch(`${base}/api/events?client=${clientId}${query && `&${query}`}`, {
      signal: log.controller.signal
    })
    if (!response.ok || !response.body) throw new Error(`events: HTTP ${response.status}`)
    log.reading = log.read(response.body)
    return log
  }

  private async read(body: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true })
        let end: number
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          let channel = 'message'
          const data: string[] = []
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) channel = line.slice(7)
            else if (line.startsWith('data: ')) data.push(line.slice(6))
            else if (line === 'data:') data.push('')
          }
          if (data.length === 0) continue
          const text = data.join('\n')
          this.events.push({ channel, data: text ? JSON.parse(text) : undefined, at: Date.now() })
          for (const wake of this.waiters.splice(0)) wake()
        }
      }
    } catch (error) {
      if ((error as Error).name !== 'AbortError') throw error
    }
  }

  of<T = unknown>(channel: string): T[] {
    return this.events.filter((e) => e.channel === channel).map((e) => e.data as T)
  }

  /** Resolves with the first event (from `from` on) that matches, or fails after `timeoutMs`. */
  async waitFor<T = unknown>(
    channel: string,
    match: (data: T) => boolean,
    timeoutMs = 20_000,
    from = 0
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.events.slice(from).find((e) => e.channel === channel && match(e.data as T))
      if (found) return found.data as T
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`no '${channel}' event matched within ${timeoutMs} ms`)
      await new Promise<void>((wake) => {
        const timer = setTimeout(wake, left)
        this.waiters.push(() => {
          clearTimeout(timer)
          wake()
        })
      })
    }
  }

  async close(): Promise<void> {
    this.controller.abort()
    await this.reading.catch(() => {})
  }
}

export interface FakeRequest {
  id: string
  method: string
  path: string
  hasAuthorization: boolean
  token: string | null
  accept: string | null
  status?: number
  aborted?: boolean
  completed?: boolean
  payload?: {
    action: string
    model: string
    input: string
    width: number
    height: number
    seed: number
    steps: number
    n_samples: number
    stream?: string
    negative_prompt?: string
    v4_prompt?: string
  }
}

export const fake = {
  async requests(control: string): Promise<FakeRequest[]> {
    return (await fetch(`${control}/requests`)).json() as Promise<FakeRequest[]>
  },
  async reset(control: string): Promise<void> {
    await fetch(`${control}/reset`, { method: 'POST' })
  },
  async fail(
    control: string,
    failure: { path?: string; status: number; count?: number; retryAfter?: number }
  ): Promise<void> {
    const response = await fetch(`${control}/fail`, {
      method: 'POST',
      body: JSON.stringify(failure)
    })
    if (!response.ok) throw new Error(await response.text())
  },
  async configure(control: string, patch: Record<string, unknown>): Promise<void> {
    await fetch(`${control}/config`, { method: 'POST', body: JSON.stringify(patch) })
  }
}

/** PNG tEXt chunks (keyword → text). */
export function pngTextChunks(png: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let offset = 8
  while (offset + 8 <= png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'tEXt') {
      const nul = data.indexOf(0)
      out[data.toString('latin1', 0, nul)] = data.toString('latin1', nul + 1)
    }
    if (type === 'IEND') break
    offset += 12 + length
  }
  return out
}
