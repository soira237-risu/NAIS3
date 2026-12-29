import type { NaisApi } from '../../../preload/index'
import { toMediaUrl } from '@shared/media-url'
import {
  applyQueuePatch,
  QUEUE_PATCH_EVENT,
  QUEUE_PATCH_PARAM,
  QUEUE_PATCH_VALUE,
  QUEUE_SNAPSHOT_EVENT,
  QueueDigest,
  type QueueBase,
  type QueuePatchFrame,
  type QueueSnapshotFrame
} from '@shared/queue-patch'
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
import { UnsavedEdits } from './unsaved-edits'

// window.nais for the web client of the NAIS3 server (src/server). invoke() is a POST to
// /api/invoke/<channel>, on() listens on one shared EventSource (/api/events), and image URLs in
// server answers (nais-image://local/?...) are rewritten to the same-origin /media route.

export { MEDIA_PATH, NAIS_IMAGE_PREFIX, toMediaUrl } from '@shared/media-url'
/** Must match src/server/http/previews.ts */
export const PREVIEW_PATH = '/api/preview'
const PREVIEW_SEQ_HEADER = 'x-nais-preview-seq'
const PREVIEW_ID_HEADER = 'x-nais-preview-id'
/** Asks the event stream for `previewSeq` in place of inline pictures */
const PREVIEW_PULL_QUERY = 'previews=pull'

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
  /** Hidden for this long, the page no longer trusts its event stream (see AWAY_MS) */
  awayMs?: number
  /** A re-read without an answer for this long is given up and tried again */
  resyncTimeoutMs?: number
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

/** Small persistence writes that must survive pagehide/beforeunload/backgrounding in browsers */
const KEEPALIVE_CHANNELS = new Set(['settings:set', 'promptPresets:update'])
const KEEPALIVE_MAX_BYTES = 60_000
const textEncoder = new TextEncoder()

const CLOSED = 2

/**
 * A second queue digest mismatch this soon after the one before means patches cannot be trusted in
 * this page (a fault that keeps coming back): it asks for the whole status again, as before patches.
 */
export const QUEUE_MISMATCH_WINDOW_MS = 5 * 60_000

/**
 * After this long in the background the event stream is opened anew, even one that looks open: a
 * phone that slept may hold a dead connection the browser has not noticed, or one with minutes of
 * outdated events still to be read. Quick tab switches keep their stream.
 */
export const AWAY_MS = 5000
const RESYNC_TIMEOUT_MS = 15_000
/** Minimum time between balance re-reads on reconnect (each one asks NovelAI). */
const BALANCE_INTERVAL_MS = 60_000

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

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
  const awayMs = options.awayMs ?? AWAY_MS
  const resyncTimeoutMs = options.resyncTimeoutMs ?? RESYNC_TIMEOUT_MS
  const reconnectDelay =
    options.reconnectDelayMs ?? ((attempt: number) => Math.min(1000 * 2 ** attempt, 15_000))
  const listeners = new Map<string, Set<Listener>>()
  let source: EventSourceLike | null = null
  let opened = false
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let resyncing: Promise<void> | null = null
  let resyncAgain = false
  let resyncAttempt = 0
  let resyncTimer: ReturnType<typeof setTimeout> | undefined
  /** Counts 'queue:changed' from the stream: one that arrives during a re-read is the newer one */
  let queueEvents = 0
  /** The queue as the current stream last told it, for its next patch (shared/queue-patch.ts) */
  let queueBase: QueueBase | null = null
  const queueDigest = new QueueDigest()
  /** Set once patches proved untrustworthy here: streams then carry the whole status */
  let queuePatchesOff = false
  let lastQueueMismatchAt = Number.NEGATIVE_INFINITY
  let hiddenAt: number | null = null
  let lastBalanceAt = Number.NEGATIVE_INFINITY
  /** Edits the server did not answer to; settled before the stores read their state again */
  const unsaved = new UnsavedEdits()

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
    transfer?: RemoteTransfer,
    signal?: AbortSignal
  ): Promise<unknown> {
    let response: Response
    let text: string
    const bodyText = request === undefined ? '' : JSON.stringify(request)
    const keepalive =
      KEEPALIVE_CHANNELS.has(channel) && textEncoder.encode(bodyText).byteLength <= KEEPALIVE_MAX_BYTES
    try {
      response = await options.fetch(`/api/invoke/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: {
          ...transfer?.headers,
          'content-type': 'application/json',
          'x-nais-client': clientId
        },
        body: bodyText,
        ...(keepalive ? { keepalive: true } : {}),
        ...(signal ? { signal } : {})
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

  /** An invoke of the app: its reads and writes are followed for edits that did not get through */
  async function invokeTracked(channel: string, request: unknown): Promise<unknown> {
    const write = unsaved.begin(channel, request)
    try {
      const result = await (options.thumbCache && THUMB_CHANNELS.has(channel)
        ? invokeCardList(channel, request)
        : invokeRemote(channel, request))
      write?.saved()
      unsaved.learn(channel, request, result)
      return result
    } catch (error) {
      if (error instanceof ServerUnreachableError) {
        write?.unreachable()
        // The event stream may have survived what this request did not: then nothing else would
        // bring the page back to the server
        if (write && resyncTimer === undefined) retryResync()
      } else write?.refused()
      throw error
    }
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

  // Generation previews (src/server/http/previews.ts): the event says a newer one exists; it is
  // fetched when no fetch is running, so a slow link gets fewer previews instead of a backlog.
  // An event with the picture inline (a server from before this) is handed on as it is
  let previewWanted = 0
  let previewHave = 0
  let previewFetching = false
  /** The newest progress event per generation, so a fetched preview never moves the step back */
  let lastProgress: { id: string; stepIx: number; totalSteps: number } | null = null
  /** Items the newest queue event shows generating; a late preview of any other is dropped */
  let generating = new Set<string>()

  function onProgress(payload: unknown): void {
    const progress = payload as {
      id?: unknown
      stepIx?: unknown
      totalSteps?: unknown
      previewSeq?: unknown
    } | null
    if (!progress || typeof progress.previewSeq !== 'number' || typeof progress.id !== 'string') {
      emit('generation:progress', payload)
      return
    }
    const { previewSeq, ...rest } = progress
    lastProgress = {
      id: progress.id,
      stepIx: Number(progress.stepIx),
      totalSteps: Number(progress.totalSteps)
    }
    generating.add(progress.id)
    emit('generation:progress', rest)
    previewWanted = Math.max(previewWanted, previewSeq)
    if (!previewFetching) void pullPreviews()
  }

  async function pullPreviews(): Promise<void> {
    previewFetching = true
    try {
      while (previewHave < previewWanted) {
        const response = await options.fetch(PREVIEW_PATH, { cache: 'no-store' })
        if (!response.ok) {
          // Nothing to show any more (the generation ended); the body is empty
          void response.body?.cancel().catch(() => {})
          return
        }
        const seq = Number(response.headers.get(PREVIEW_SEQ_HEADER))
        const id = response.headers.get(PREVIEW_ID_HEADER)
        const bytes = new Uint8Array(await response.arrayBuffer())
        // The server only ever has its newest one; an older or repeated answer ends the round
        if (!Number.isFinite(seq) || seq <= previewHave) return
        previewHave = seq
        if (!id || !generating.has(id) || lastProgress?.id !== id) continue
        emit('generation:progress', { ...lastProgress, previewPng: toBase64(bytes) })
      }
    } catch (error) {
      console.warn('nais preview: could not load the generation preview:', error)
    } finally {
      previewFetching = false
    }
  }

  function noteQueue(payload: unknown): void {
    const items = (payload as { items?: { id?: unknown; state?: unknown }[] } | null)?.items
    if (!Array.isArray(items)) return
    generating = new Set(
      items.flatMap((item) =>
        item?.state === 'generating' && typeof item.id === 'string' ? [item.id] : []
      )
    )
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
      if (channel === 'queue:changed') {
        queueEvents++
        noteQueue(payload)
      }
      if (channel === 'generation:progress') onProgress(payload)
      else emit(channel, payload)
    }
  }

  /** Parses a queue frame of `current`, or undefined when it is not for the stream in use */
  function queueFrame<T>(
    current: EventSourceLike,
    event: MessageEvent,
    name: string
  ): T | undefined {
    if (source !== current) return undefined
    try {
      return parseServerJson(String(event.data)) as T
    } catch (error) {
      console.error(`nais event '${name}' carried invalid JSON:`, error)
      return undefined
    }
  }

  /**
   * The queue as it is when the stream opened. Only kept: the page reads the queue itself when it
   * starts or comes back (hydrate, resync), as it did before streams sent snapshots.
   */
  function onQueueSnapshot(current: EventSourceLike): (event: MessageEvent) => void {
    return (event) => {
      const frame = queueFrame<QueueSnapshotFrame>(current, event, QUEUE_SNAPSHOT_EVENT)
      if (!frame) return
      // Nothing was rebuilt yet: a snapshot that does not match means this page cannot check
      // patches against the server, so it takes the whole status from now on
      if (!digestMatches(frame.status, frame.digest)) {
        console.warn(
          `nais queue: snapshot ${frame.seq} does not match its digest; using whole statuses`
        )
        queuePatchesOff = true
        connect()
        return
      }
      queueBase = { seq: frame.seq, status: frame.status }
      noteQueue(frame.status)
    }
  }

  /** True when `digest` is absent (an older server) or matches the items of `status` */
  function digestMatches(status: QueueBase['status'], digest: string | undefined): boolean {
    if (digest === undefined) return true
    try {
      return queueDigest.of(status.items) === digest
    } catch (error) {
      console.warn('nais queue: computing the digest failed:', error)
      return false
    }
  }

  /**
   * The rebuilt status differs from the server's: start over from a new stream, as for a missed
   * patch. Twice within QUEUE_MISMATCH_WINDOW_MS, the new stream carries the whole status instead.
   */
  function queueMismatch(seq: number): void {
    const at = now()
    const again = at - lastQueueMismatchAt < QUEUE_MISMATCH_WINDOW_MS
    lastQueueMismatchAt = at
    if (again) queuePatchesOff = true
    console.warn(
      `nais queue: status after patch ${seq} does not match the server's; ` +
        (again ? 'using whole statuses from now on' : 'reading it again')
    )
    connect()
  }

  /** A queue change, handed on as the whole status ('queue:changed') */
  function onQueuePatch(current: EventSourceLike): (event: MessageEvent) => void {
    return (event) => {
      const frame = queueFrame<QueuePatchFrame>(current, event, QUEUE_PATCH_EVENT)
      if (!frame) return
      const next = applyQueuePatch(queueBase, frame)
      if (!next) {
        // A change this page did not get: a new stream starts from a fresh snapshot
        console.warn(
          `nais queue: patch ${frame.seq} does not follow ${queueBase?.seq ?? 'nothing'}`
        )
        queueBase = null
        connect()
        return
      }
      if (!digestMatches(next.status, frame.digest)) {
        queueMismatch(frame.seq)
        return
      }
      queueBase = next
      queueEvents++
      noteQueue(next.status)
      emit('queue:changed', next.status)
    }
  }

  /**
   * After a gap in the event stream nothing guarantees the missed events, so the stores are told to
   * read again what they keep from events ('events:missed'), and the queue status is replayed as
   * the event it would have been. Asked for again while it runs, it runs once more: the gap may
   * have been after its answer. Without an answer it keeps trying as long as the page is visible.
   */
  function resync(): Promise<void> {
    clearTimeout(resyncTimer)
    resyncTimer = undefined
    if (resyncing) {
      resyncAgain = true
      return resyncing
    }
    resyncing = (async () => {
      do {
        resyncAgain = false
        if (!(await catchUp())) return retryResync()
      } while (resyncAgain)
      resyncAttempt = 0
      void refreshBalance()
    })().finally(() => {
      resyncing = null
    })
    return resyncing
  }

  /** False when the server could not be reached */
  async function catchUp(): Promise<boolean> {
    const eventsBefore = queueEvents
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), resyncTimeoutMs)
    let status: unknown
    try {
      status = await invokeRemote('queue:status', undefined, undefined, timeout.signal)
    } catch (error) {
      console.warn('nais resync: queue:status failed:', error)
      if (error instanceof ServerUnreachableError) return false
    } finally {
      clearTimeout(timer)
    }
    if (unsaved.size > 0 || unsaved.pending > 0) {
      try {
        await unsaved.flush((channel, request) => invokeTracked(channel, request))
      } catch (error) {
        console.warn('nais resync: saving earlier edits failed:', error)
        if (error instanceof ServerUnreachableError) return false
      }
    }
    emit('events:missed', {} satisfies IpcEventMap['events:missed'])
    if (status !== undefined && queueEvents === eventsBefore) {
      noteQueue(status)
      emit('queue:changed', status)
    }
    return true
  }

  function retryResync(): void {
    // Hidden, the page starts over when it is shown again
    if (options.document?.visibilityState === 'hidden') return
    resyncTimer = setTimeout(() => void resync(), reconnectDelay(resyncAttempt++))
  }

  async function refreshBalance(): Promise<void> {
    if (now() - lastBalanceAt < BALANCE_INTERVAL_MS) return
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

  function connect(): void {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    source?.close()
    queueBase = null
    previewWanted = 0
    previewHave = 0
    lastProgress = null
    const patches = queuePatchesOff ? '' : `&${QUEUE_PATCH_PARAM}=${QUEUE_PATCH_VALUE}`
    const current = options.createEventSource(
      `/api/events?client=${encodeURIComponent(clientId)}${patches}&${PREVIEW_PULL_QUERY}`
    )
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
      // The stream that comes next (the browser's own retry too) starts with its own snapshot
      queueBase = null
      options.connection?.streamFailed()
      // CONNECTING = the browser retries by itself; CLOSED = it gave up (e.g. server restarting
      // answered with an error status), so retry here with a growing delay
      if (current.readyState !== CLOSED) return
      current.close()
      reconnectTimer = setTimeout(connect, reconnectDelay(reconnectAttempt++))
    })
    current.addEventListener(QUEUE_SNAPSHOT_EVENT, onQueueSnapshot(current))
    current.addEventListener(QUEUE_PATCH_EVENT, onQueuePatch(current))
    for (const channel of listeners.keys()) current.addEventListener(channel, dispatch(channel))
  }

  options.document?.addEventListener('visibilitychange', () => {
    if (options.document?.visibilityState !== 'visible') {
      hiddenAt ??= now()
      return
    }
    const away = hiddenAt !== null && now() - hiddenAt >= awayMs
    hiddenAt = null
    // A new stream re-reads the state once it is open (connect)
    if (away || !source || source.readyState === CLOSED) connect()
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
      return (await invokeTracked(channel, request)) as IpcInvokeMap[C]['res']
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
