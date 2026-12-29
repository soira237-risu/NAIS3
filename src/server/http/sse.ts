import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  QUEUE_PATCH_EVENT,
  QUEUE_SNAPSHOT_EVENT,
  type QueuePatchFrame
} from '../../shared/queue-patch'
import type { QueueStatus } from '../../shared/types'
import type { IpcSender } from '../electron-shim/hub'
import { QueuePatches } from './queue-stream'

// Server-sent events: one stream per open browser tab. Every main-process broadcast goes to all
// streams; replies a handler addresses to its caller (event.sender.send) go only to the streams
// of the client that made the request (`x-nais-client` on the invoke, `?client=` here).

const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/
const CHANNEL = /^[A-Za-z0-9:._-]{1,128}$/
/** A stream that has this much unsent data is a client that stopped reading; it is dropped. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024
const QUEUE_CHANGED = 'queue:changed'

export function isValidClientId(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_ID.test(value)
}

/** One SSE frame. `data:` is empty for an undefined payload (the client turns it back). */
export function eventFrame(channel: string, payload: unknown): string {
  const data = payload === undefined ? '' : JSON.stringify(payload)
  return `event: ${channel}\ndata: ${data}\n\n`
}

export interface EventStreamOptions {
  keepAliveMs?: number
  /** The queue as it is now, for the snapshot a stream that takes queue patches starts from */
  queueStatus?: () => QueueStatus | undefined
}

export class EventStreams {
  private readonly clients = new Map<string, Set<ServerResponse>>()
  /** Channels whose broadcasts carry a payload per stream (perStream) */
  private readonly perStreamChannels = new Map<
    string,
    (payload: unknown) => (res: ServerResponse) => unknown
  >()
  private readonly keepAlive: NodeJS.Timeout
  private readonly queueStatus: (() => QueueStatus | undefined) | undefined
  private readonly queue = new QueuePatches()
  /** Streams that get 'queue:patch' instead of 'queue:changed' (shared/queue-patch.ts) */
  private readonly patchStreams = new Set<ServerResponse>()
  /** Of those, the ones that opened before any queue status was known */
  private readonly unseeded = new Set<ServerResponse>()
  private closed = false
  private anonymous = 0

  constructor({ keepAliveMs = 15_000, queueStatus }: EventStreamOptions = {}) {
    this.queueStatus = queueStatus
    // Comments keep proxies and mobile networks from timing out an idle stream
    this.keepAlive = setInterval(() => this.writeAll(': keep-alive\n\n'), keepAliveMs)
    this.keepAlive.unref()
  }

  /** Number of open streams (all clients). */
  get size(): number {
    let count = 0
    for (const streams of this.clients.values()) count += streams.size
    return count
  }

  hasClient(clientId: string): boolean {
    return (this.clients.get(clientId)?.size ?? 0) > 0
  }

  /**
   * Takes over the response as an event stream for `clientId` (a fresh id if absent). `greeting`
   * is a frame sent to this stream first (the server's boot id, see server.ts). With
   * `queuePatches` the stream gets the queue as a snapshot and then patches.
   */
  open(
    req: IncomingMessage,
    res: ServerResponse,
    clientId: string | null,
    greeting?: string,
    queuePatches = false
  ): void {
    if (this.closed) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('shutting down')
      return
    }
    const id = clientId ?? `anonymous-${++this.anonymous}`
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // nginx-style proxies otherwise hold the stream back until a buffer fills
      'x-accel-buffering': 'no'
    })
    req.socket.setNoDelay(true)
    req.socket.setTimeout(0)
    // Reconnect quickly after a restart or network change; the client re-reads state on reconnect
    res.write('retry: 2000\n: connected\n\n')
    if (greeting) res.write(greeting)
    if (queuePatches) this.startPatches(res)

    const streams = this.clients.get(id) ?? new Set<ServerResponse>()
    this.clients.set(id, streams)
    streams.add(res)
    const remove = (): void => {
      streams.delete(res)
      this.patchStreams.delete(res)
      this.unseeded.delete(res)
      if (streams.size === 0 && this.clients.get(id) === streams) this.clients.delete(id)
    }
    res.once('close', remove)
    req.once('close', remove)
  }

  /** Sends an event to every stream. */
  broadcast(channel: string, payload: unknown): void {
    const perStream = this.perStreamChannels.get(channel)
    if (perStream) return this.broadcastEach(channel, perStream(payload))
    if (!CHANNEL.test(channel)) return
    if (channel === QUEUE_CHANGED && isQueueStatus(payload)) return this.queueChanged(payload)
    this.writeAll(eventFrame(channel, payload))
  }

  /**
   * Lets the broadcasts of `channel` carry a payload per stream: `payloadFor` gets the broadcast
   * payload once and returns what each stream gets.
   */
  perStream(
    channel: string,
    payloadFor: (payload: unknown) => (res: ServerResponse) => unknown
  ): void {
    this.perStreamChannels.set(channel, payloadFor)
  }

  /** Sends an event to every stream; one frame per distinct payload, shared by those streams. */
  private broadcastEach(channel: string, payloadFor: (res: ServerResponse) => unknown): void {
    if (!CHANNEL.test(channel)) return
    const frames = new Map<unknown, string>()
    for (const streams of this.clients.values()) {
      for (const res of streams) {
        const payload = payloadFor(res)
        let frame = frames.get(payload)
        if (frame === undefined) frames.set(payload, (frame = eventFrame(channel, payload)))
        this.write(res, frame)
      }
    }
  }

  /** Sends an event to the streams of one client. */
  sendTo(clientId: string, channel: string, payload: unknown): void {
    if (!CHANNEL.test(channel)) return
    const streams = this.clients.get(clientId)
    if (!streams) return
    const frame = eventFrame(channel, payload)
    for (const res of streams) this.write(res, frame)
  }

  /** Sends an event to every stream except those of `clientId`, whose request caused it. */
  broadcastToOthers(clientId: string | undefined, channel: string, payload: unknown): void {
    if (!CHANNEL.test(channel)) return
    const frame = eventFrame(channel, payload)
    for (const [id, streams] of this.clients) {
      if (id === clientId) continue
      for (const res of streams) this.write(res, frame)
    }
  }

  /** `event.sender` for a request from `clientId`: reaches only that client's streams. */
  senderFor(clientId: string): IpcSender {
    return {
      // Electron delivers only the first argument to the renderer listener (preload `on`)
      send: (channel, ...args) => this.sendTo(clientId, channel, args[0]),
      isDestroyed: () => this.closed || !this.hasClient(clientId)
    }
  }

  /** Ends every stream and stops accepting new ones. */
  closeAll(): void {
    this.closed = true
    clearInterval(this.keepAlive)
    this.patchStreams.clear()
    this.unseeded.clear()
    for (const streams of this.clients.values()) {
      for (const res of streams) res.end()
    }
    this.clients.clear()
  }

  /** A queue change: the whole status for some streams, a patch for those that take patches */
  private queueChanged(status: QueueStatus): void {
    const patch = this.queue.change(status, this.patchStreams.size > 0)
    let full: string | undefined
    for (const streams of this.clients.values()) {
      for (const res of streams) {
        if (!this.patchStreams.has(res))
          this.write(res, (full ??= eventFrame(QUEUE_CHANGED, status)))
      }
    }
    if (patch) this.sendPatch(patch)
  }

  private sendPatch(patch: QueuePatchFrame): void {
    let frame: string | undefined
    let whole: string | undefined
    for (const res of this.patchStreams) {
      if (this.unseeded.delete(res)) {
        this.write(res, (whole ??= eventFrame(QUEUE_PATCH_EVENT, this.queue.whole(patch))))
      } else {
        this.write(res, (frame ??= eventFrame(QUEUE_PATCH_EVENT, patch)))
      }
    }
  }

  /** Sends a new stream the queue as it is, after bringing the other streams up to it */
  private startPatches(res: ServerResponse): void {
    let latest: QueueStatus | undefined
    try {
      latest = this.queueStatus?.()
    } catch (error) {
      console.error('NAIS3 server: reading the queue for a new stream failed:', error)
    }
    const { snapshot, patch } = this.queue.snapshot(latest, this.patchStreams.size > 0)
    if (patch) this.sendPatch(patch)
    this.patchStreams.add(res)
    if (snapshot) this.write(res, eventFrame(QUEUE_SNAPSHOT_EVENT, snapshot))
    else this.unseeded.add(res)
  }

  private writeAll(frame: string): void {
    for (const streams of this.clients.values()) {
      for (const res of streams) this.write(res, frame)
    }
  }

  private write(res: ServerResponse, frame: string): void {
    if (res.writableEnded || res.destroyed) return
    if (res.writableLength > MAX_BUFFERED_BYTES) {
      // The client went away without closing the socket (phone asleep) or cannot keep up;
      // dropping the stream frees the buffer, and the client resyncs when it reconnects
      res.destroy()
      return
    }
    res.write(frame)
  }
}

function isQueueStatus(value: unknown): value is QueueStatus {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { items?: unknown }).items)
  )
}
