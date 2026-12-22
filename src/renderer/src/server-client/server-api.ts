import type { NaisApi } from '../../../preload/index'
import type { IpcEventMap, IpcInvokeMap } from '@shared/types'
import { createFileChannels, type FileIo, type RemoteTransfer } from './file-channels'
import type { LocalChannelTable } from './local-channels'
import {
  resolveThumbRefs,
  THUMB_CHANNELS,
  THUMB_REFS_HEADER,
  ThumbRefsError,
  type ThumbCache
} from './thumb-cache'

// window.nais for the web client of the NAIS3 server (src/server). invoke() is a POST to
// /api/invoke/<channel>, on() listens on one shared EventSource (/api/events), and image URLs in
// server answers (nais-image://local/?...) are rewritten to the same-origin /media route.

export const NAIS_IMAGE_PREFIX = 'nais-image://local/'
export const MEDIA_PATH = '/media'

/**
 * `nais-image://local/?path=…` → `/media?path=…`. Only strings that start with the prefix are
 * image URLs; text that merely contains it (a prompt, a note) is left alone.
 */
export function toMediaUrl(value: string): string {
  return value.startsWith(NAIS_IMAGE_PREFIX)
    ? `${MEDIA_PATH}${value.slice(NAIS_IMAGE_PREFIX.length)}`
    : value
}

/** JSON.parse that rewrites every image URL string, at any depth. */
export function parseServerJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) =>
    typeof value === 'string' ? toMediaUrl(value) : value
  )
}

type Listener = (payload: unknown) => void
type InvokeChannel = keyof IpcInvokeMap

/**
 * Channels answered in the browser without asking the server. Window controls belong to the
 * browser (its own zoom, no frame to minimize); the server's answers would be meaningless.
 */
export const LOCAL_CHANNELS: Partial<{
  [C in InvokeChannel]: (request: IpcInvokeMap[C]['req']) => IpcInvokeMap[C]['res']
}> = {
  'window:control': () => undefined,
  'window:setBackground': () => undefined,
  'window:getZoom': () => ({ factor: 1 }),
  'window:zoom': () => ({ factor: 1 })
}

export function isLocalChannel(channel: string): boolean {
  return Object.prototype.hasOwnProperty.call(LOCAL_CHANNELS, channel)
}

export interface EventSourceLike {
  readonly readyState: number
  addEventListener(type: string, listener: (event: MessageEvent) => void): void
  close(): void
}

interface VisibilityTarget {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
}

export interface ServerApiOptions {
  fetch: typeof fetch
  createEventSource: (url: string) => EventSourceLike
  document?: VisibilityTarget
  clientId?: string
  now?: () => number
  /** Minimum time between balance re-reads on reconnect (each one asks NovelAI). */
  balanceIntervalMs?: number
  reconnectDelayMs?: (attempt: number) => number
  /** Browser file picker and downloads; without it, file dialogs report a cancel. */
  files?: FileIo
  /** Channels answered in the page with browser APIs (local-channels.ts) */
  localChannels?: LocalChannelTable
  /** Runs before a request goes to the server, still inside the caller's user gesture */
  beforeInvoke?: (channel: string, request: unknown) => void
  /** Every new event stream, for server events outside window.nais (server-lifecycle.ts) */
  onEventSource?: (source: EventSourceLike) => void
  /**
   * Where card thumbnails are kept between page loads (thumb-cache.ts). Without one, or when it
   * resolves to null, card lists come with their thumbnails inline.
   */
  thumbCache?: ThumbCache | null | Promise<ThumbCache | null>
  /** Told about every sign that the server can or cannot be reached */
  connection?: ConnectionSignals
  /** Shown to the user when a request got no answer (the browser says "Failed to fetch") */
  unreachableMessage?: () => string
}

/** What the page learns about the server from its own traffic (connection-status.ts) */
export interface ConnectionSignals {
  streamOpened(): void
  streamFailed(): void
  requestAnswered(): void
  requestFailed(): void
}

/** The request never got an answer from the server (no network, server down, proxy error) */
export class ServerUnreachableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ServerUnreachableError'
  }
}

/** A proxy in front of the server (tailscale serve) answers these while the server is down */
const PROXY_DOWN_STATUS = new Set([502, 503, 504])

const CLOSED = 2

/** A random id for this page (crypto.randomUUID needs a secure context; plain http may not be). */
export function randomClientId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export type ServerNaisApi = NaisApi & {
  runtime: 'server'
  /** This page's id: events a handler sends to its caller only (event.sender) reach it. */
  readonly clientId: string
  /** Opens a new event stream now instead of waiting for the browser's own retry */
  reconnect(): void
}

export function createServerApi(options: ServerApiOptions): ServerNaisApi {
  const clientId = options.clientId ?? randomClientId()
  const now = options.now ?? Date.now
  const balanceIntervalMs = options.balanceIntervalMs ?? 60_000
  const reconnectDelay =
    options.reconnectDelayMs ?? ((attempt: number) => Math.min(1000 * 2 ** attempt, 15_000))
  const listeners = new Map<string, Set<Listener>>()
  let source: EventSourceLike | null = null
  let opened = false
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let resyncing: Promise<void> | null = null
  let lastBalanceAt = Number.NEGATIVE_INFINITY

  function unreachable(channel: string, cause: unknown): ServerUnreachableError {
    options.connection?.requestFailed()
    return new ServerUnreachableError(
      options.unreachableMessage?.() ??
        `${channel}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    )
  }

  async function invokeRemote(
    channel: string,
    request: unknown,
    transfer?: RemoteTransfer
  ): Promise<unknown> {
    let response: Response
    let text: string
    try {
      response = await options.fetch(`/api/invoke/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: {
          ...transfer?.headers,
          'content-type': 'application/json',
          'x-nais-client': clientId
        },
        body: request === undefined ? '' : JSON.stringify(request)
      })
      transfer?.onResponse?.(response)
      text = await response.text()
    } catch (error) {
      throw unreachable(channel, error)
    }
    let body: { result?: unknown; error?: unknown } | null = null
    try {
      body = text ? (parseServerJson(text) as { result?: unknown; error?: unknown }) : {}
    } catch {
      body = null
    }
    if (body === null && PROXY_DOWN_STATUS.has(response.status)) {
      throw unreachable(channel, new Error(`HTTP ${response.status}`))
    }
    options.connection?.requestAnswered()
    if (!response.ok || body === null) {
      const message =
        body && typeof body.error === 'string' ? body.error : `${channel}: HTTP ${response.status}`
      throw new Error(message)
    }
    transfer?.onBody?.(body)
    // { result: undefined } arrives as {}
    return body.result
  }

  async function fetchThumbs(channel: string, hashes: string[]): Promise<Record<string, string>> {
    const response = await options.fetch('/api/thumbs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nais-client': clientId },
      body: JSON.stringify({ channel, hashes })
    })
    if (!response.ok) throw new Error(`thumbnails: HTTP ${response.status}`)
    const body = (await response.json()) as { thumbs?: Record<string, string> }
    return body.thumbs ?? {}
  }

  /**
   * A card list with its thumbnails as references, filled in from the browser's copies
   * (thumb-cache.ts). Anything going wrong after the list arrived falls back to the plain list.
   */
  async function invokeCardList(channel: string, request: unknown): Promise<unknown> {
    let cache: ThumbCache | null = null
    try {
      cache = (await options.thumbCache) ?? null
    } catch {
      cache = null
    }
    if (!cache) return invokeRemote(channel, request)
    let referenced = false
    const result = await invokeRemote(channel, request, {
      headers: { [THUMB_REFS_HEADER]: '1' },
      onResponse: (response) => {
        referenced = response.headers.get(THUMB_REFS_HEADER) === '1'
      }
    })
    if (!referenced) return result
    try {
      return await resolveThumbRefs(channel, result, cache, fetchThumbs)
    } catch (error) {
      if (!(error instanceof ThumbRefsError)) {
        console.warn(`nais ${channel}: kept thumbnails unavailable, loading the full list:`, error)
      }
      return invokeRemote(channel, request)
    }
  }

  function emit(channel: string, payload: unknown): void {
    const set = listeners.get(channel)
    if (!set) return
    for (const listener of [...set]) {
      try {
        listener(payload)
      } catch (error) {
        console.error(`nais event listener for '${channel}' failed:`, error)
      }
    }
  }

  function dispatch(channel: string): (event: MessageEvent) => void {
    return (event) => {
      let payload: unknown
      try {
        payload = event.data === '' ? undefined : parseServerJson(String(event.data))
      } catch (error) {
        console.error(`nais event '${channel}' carried invalid JSON:`, error)
        return
      }
      emit(channel, payload)
    }
  }

  /**
   * After a gap in the event stream nothing guarantees the missed events, so the state that
   * stores keep from events is read again and replayed as those events.
   */
  function resync(): Promise<void> {
    if (resyncing) return resyncing
    resyncing = (async () => {
      try {
        const status = await invokeRemote('queue:status', undefined)
        emit('queue:changed', status)
      } catch (error) {
        console.warn('nais resync: queue:status failed:', error)
      }
      if (now() - lastBalanceAt >= balanceIntervalMs) {
        lastBalanceAt = now()
        try {
          const balance = (await invokeRemote('nai:balance', undefined)) as
            IpcInvokeMap['nai:balance']['res'] | undefined
          if (balance && typeof balance.anlas === 'number') {
            emit('anlas:balance', {
              anlas: balance.anlas,
              tier: balance.tier,
              ...(balance.usage ? { usage: balance.usage } : {})
            } satisfies IpcEventMap['anlas:balance'])
          }
        } catch (error) {
          console.warn('nais resync: nai:balance failed:', error)
        }
      }
    })().finally(() => {
      resyncing = null
    })
    return resyncing
  }

  function connect(): void {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    source?.close()
    const current = options.createEventSource(`/api/events?client=${encodeURIComponent(clientId)}`)
    source = current
    options.onEventSource?.(current)
    current.addEventListener('open', () => {
      if (source !== current) return
      reconnectAttempt = 0
      options.connection?.streamOpened()
      // The first open is the page's start; stores load their own state then
      if (opened) void resync()
      opened = true
    })
    current.addEventListener('error', () => {
      if (source !== current) return
      options.connection?.streamFailed()
      // CONNECTING = the browser retries by itself; CLOSED = it gave up (e.g. server restarting
      // answered with an error status), so retry here with a growing delay
      if (current.readyState !== CLOSED) return
      current.close()
      reconnectTimer = setTimeout(connect, reconnectDelay(reconnectAttempt++))
    })
    for (const channel of listeners.keys()) current.addEventListener(channel, dispatch(channel))
  }

  options.document?.addEventListener('visibilitychange', () => {
    if (options.document?.visibilityState !== 'visible') return
    // Phones drop the stream in the background; reconnect if it is gone and re-read state
    if (!source || source.readyState === CLOSED) connect()
    else void resync()
  })

  const fileChannels = options.files
    ? createFileChannels({ fetch: options.fetch, clientId, io: options.files, now })
    : null

  const api: ServerNaisApi = {
    runtime: 'server',
    clientId,
    reconnect: connect,
    async invoke<C extends InvokeChannel>(
      channel: C,
      request: IpcInvokeMap[C]['req']
    ): Promise<IpcInvokeMap[C]['res']> {
      const local = (options.localChannels?.[channel] ?? LOCAL_CHANNELS[channel]) as
        | ((
            request: IpcInvokeMap[C]['req']
          ) => IpcInvokeMap[C]['res'] | Promise<IpcInvokeMap[C]['res']>)
        | undefined
      if (local) return local(request)
      const viaFiles = fileChannels?.get(channel)
      if (viaFiles) {
        const remote = (req: unknown, transfer?: RemoteTransfer): Promise<unknown> =>
          invokeRemote(channel, req, transfer)
        return (await viaFiles(request, remote)) as IpcInvokeMap[C]['res']
      }
      options.beforeInvoke?.(channel, request)
      if (options.thumbCache && THUMB_CHANNELS.has(channel)) {
        return (await invokeCardList(channel, request)) as IpcInvokeMap[C]['res']
      }
      return (await invokeRemote(channel, request)) as IpcInvokeMap[C]['res']
    },
    on<C extends keyof IpcEventMap>(
      channel: C,
      listener: (payload: IpcEventMap[C]) => void
    ): () => void {
      let set = listeners.get(channel)
      if (!set) {
        set = new Set()
        listeners.set(channel, set)
        source?.addEventListener(channel, dispatch(channel))
      }
      const wrapped: Listener = (payload) => listener(payload as IpcEventMap[C])
      set.add(wrapped)
      return () => {
        set.delete(wrapped)
      }
    }
  }

  connect()
  return api
}
