import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { DATA_CHANGED_EVENT } from '../../shared/data-changes'
import { QUEUE_PATCH_PARAM, QUEUE_PATCH_VALUE } from '../../shared/queue-patch'
import { HELLO_EVENT, RESTARTING_EVENT } from '../../shared/server-protocol'
import type { QueueStatus } from '../../shared/types'
import { invoke, onBroadcast } from '../electron-shim/hub'
import { changedScope } from './data-changes'
import { FileTransfer } from './file-transfer'
import { DEFAULT_BODY_LIMIT, handleInvoke, handleThumbs, sendJson } from './invoke'
import { serveMedia } from './media'
import { isHostAllowed, isSameOriginRequest } from './security'
import { LatestPreview, PREVIEW_PATH, PREVIEW_PULL_PARAM, PREVIEW_PULL_VALUE } from './previews'
import { EventStreams, eventFrame, isValidClientId } from './sse'
import { serveStatic } from './static-files'

// HTTP transport for the server: the browser client's window.nais talks to the main process
// through these routes.
//
//   POST /api/invoke/:channel   ipcRenderer.invoke
//   GET  /api/events?client=id  ipcRenderer.on (server-sent events; &queue=patch: the queue as
//                               patches, see shared/queue-patch.ts)
//   POST /api/thumbs            card thumbnails a client is missing (see ./thumb-refs)
//   POST /api/upload            a file for an open dialog (see ./file-transfer)
//   GET  /api/download/:token   a file a save dialog produced, once
//   GET  /api/preview           the newest generation preview, for streams opened with
//                               &previews=pull (see ./previews)
//   GET  /media?...             the nais-image:// protocol
//   GET  /healthz               200 once the main process has opened the database
//   GET  anything else          the built web client
//
// Every event stream starts with `nais:hello` { bootId }, and `nais:restarting` { bootId } is sent
// to all streams before a restart (announceRestart). /healthz reports the same bootId, so a client
// can tell a restarted server from the one it was talking to (server-client/server-lifecycle.ts).

export interface NaisHttpOptions {
  /** Built web client directory; null serves no static files. */
  staticDir: string | null
  /** Accepted Host values (NAIS_ALLOWED_HOSTS); null accepts any. */
  allowedHosts: string[] | null
  bodyLimit?: number
  keepAliveMs?: number
  /** Folder for uploads and downloads (`${NAIS_DATA_DIR}/tmp`); null turns file dialogs off. */
  tempDir?: string | null
  /** Largest accepted upload in bytes. */
  uploadLimit?: number
  /** Identifies this server process to clients (a random id when absent). */
  bootId?: string
  /** The generation queue as it is now: where a stream that takes queue patches starts */
  queueStatus?: () => QueueStatus | undefined
}

export interface NaisHttpServer {
  readonly server: Server
  readonly events: EventStreams
  readonly files: FileTransfer | null
  readonly bootId: string
  listen(port: number, host: string): Promise<AddressInfo>
  /** Tells every open stream that this process is about to exit and start again. */
  announceRestart(): void
  /** Ends event streams, stops accepting requests and closes idle connections. */
  close(): Promise<void>
}

const INVOKE_PREFIX = '/api/invoke/'
const DOWNLOAD_PREFIX = '/api/download/'
const THUMBS_PATH = '/api/thumbs'
/** A request lists at most MAX_THUMB_HASHES hashes of 34 bytes each */
const THUMBS_BODY_LIMIT = 1024 * 1024

function splitUrl(raw: string | undefined): { path: string; search: string } {
  const url = raw ?? '/'
  const query = url.indexOf('?')
  return query < 0
    ? { path: url, search: '' }
    : { path: url.slice(0, query), search: url.slice(query) }
}

/** 405. Given `req`, its unread body is drained first */
function methodNotAllowed(res: ServerResponse, allow: string, req?: IncomingMessage): void {
  req?.resume()
  res.setHeader('allow', allow)
  sendJson(res, 405, { error: 'Method not allowed' })
}

/** 403 for a request that does not come from the page itself; true when it was rejected */
function rejectCrossOrigin(req: IncomingMessage, res: ServerResponse, drainBody: boolean): boolean {
  if (isSameOriginRequest(req)) return false
  if (drainBody) req.resume()
  sendJson(res, 403, { error: 'Origin not allowed' })
  return true
}

async function healthz(res: ServerResponse, bootId: string): Promise<void> {
  try {
    const status = (await invoke('db:status', [])) as { version?: unknown } | undefined
    if (typeof status?.version === 'number' && status.version > 0) {
      sendJson(res, 200, { ok: true, dbVersion: status.version, bootId })
      return
    }
    sendJson(res, 503, { ok: false, error: 'database is not open', bootId })
  } catch (error) {
    sendJson(res, 503, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      bootId
    })
  }
}

function isGenerating(status: unknown): boolean {
  const items = (status as { items?: { state?: unknown }[] } | null)?.items
  return Array.isArray(items) && items.some((item) => item?.state === 'generating')
}

export function createNaisHttpServer(options: NaisHttpOptions): NaisHttpServer {
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT
  const bootId = options.bootId ?? randomUUID()
  const events = new EventStreams({
    keepAliveMs: options.keepAliveMs,
    queueStatus: options.queueStatus
  })
  const stopBroadcasts = onBroadcast((channel, args) => events.broadcast(channel, args[0]))
  const files = options.tempDir
    ? new FileTransfer(options.tempDir, { uploadLimit: options.uploadLimit })
    : null
  // Streams that ask for it (&previews=pull) get previewSeq and pull the picture from
  // /api/preview; the others get it inline as before (see ./previews)
  const previews = new LatestPreview()
  const pullStreams = new WeakSet<ServerResponse>()
  events.perStream('generation:progress', (payload) => {
    const pulled = previews.take(payload)
    return (res) => (pullStreams.has(res) ? pulled : payload)
  })
  const stopPreviews = onBroadcast((channel, args) => {
    if (channel === 'queue:changed' && !isGenerating(args[0])) previews.clear()
  })

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('x-content-type-options', 'nosniff')
    if (!isHostAllowed(req.headers.host, options.allowedHosts)) {
      req.resume()
      sendJson(res, 403, { error: 'Host not allowed' })
      return
    }
    const { path, search } = splitUrl(req.url)
    const method = req.method ?? 'GET'

    if (path.startsWith(INVOKE_PREFIX)) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST')
      if (rejectCrossOrigin(req, res, true)) return
      await handleInvoke(req, res, path.slice(INVOKE_PREFIX.length), {
        bodyLimit,
        senderFor: (clientId) =>
          isValidClientId(clientId) ? events.senderFor(clientId) : undefined,
        files: files ?? undefined,
        onInvoked: (channel, request, clientId) => {
          const scope = changedScope(channel, request)
          if (scope) events.broadcastToOthers(clientId, DATA_CHANGED_EVENT, { scope })
        }
      })
      return
    }

    if (path === THUMBS_PATH) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST', req)
      if (rejectCrossOrigin(req, res, true)) return
      await handleThumbs(req, res, THUMBS_BODY_LIMIT)
      return
    }

    if (path === '/api/upload') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST', req)
      if (rejectCrossOrigin(req, res, true)) return
      if (!files) {
        req.resume()
        sendJson(res, 503, { error: 'File uploads are not available' })
        return
      }
      await files.handleUpload(req, res, search)
      return
    }

    if (path.startsWith(DOWNLOAD_PREFIX)) {
      // GET only: a HEAD would use up the one-time token without delivering the file
      if (method !== 'GET') return methodNotAllowed(res, 'GET', req)
      if (rejectCrossOrigin(req, res, false)) return
      if (!files) {
        sendJson(res, 404, { error: 'Download not found or already used' })
        return
      }
      await files.handleDownload(res, path.slice(DOWNLOAD_PREFIX.length))
      return
    }

    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD', req)

    if (path === '/api/events') {
      if (rejectCrossOrigin(req, res, false)) return
      const query = new URLSearchParams(search)
      const client = query.get('client')
      events.open(
        req,
        res,
        isValidClientId(client) ? client : null,
        eventFrame(HELLO_EVENT, { bootId }),
        query.get(QUEUE_PATCH_PARAM) === QUEUE_PATCH_VALUE
      )
      if (query.get(PREVIEW_PULL_PARAM) === PREVIEW_PULL_VALUE) {
        pullStreams.add(res)
      }
      return
    }
    if (path === PREVIEW_PATH) {
      if (rejectCrossOrigin(req, res, false)) return
      previews.serve(req, res)
      return
    }
    if (path === '/api' || path.startsWith('/api/')) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    if (path === '/media') return serveMedia(req, res, search)
    if (path === '/healthz') return healthz(res, bootId)

    // The page itself must not be framed by another site
    res.setHeader('x-frame-options', 'DENY')
    return serveStatic(req, res, options.staticDir, path)
  }

  let closing = false
  // Track idle sockets, including preconnected keep-alive sockets that never sent a request yet
  // (Node's closeIdleConnections() only closes sockets that already completed a request).
  const idleSockets = new Set<Socket>()
  const server = createServer((req, res) => {
    const { socket } = req
    idleSockets.delete(socket)
    res.once('finish', () => {
      if (closing) socket.end()
      else if (!socket.destroyed) idleSockets.add(socket)
    })
    route(req, res).catch((error: unknown) => {
      console.error('NAIS3 server: request failed:', error)
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' })
      else res.destroy()
    })
  })
  server.on('connection', (socket) => {
    if (closing) {
      socket.destroy()
      return
    }
    idleSockets.add(socket)
    socket.once('close', () => idleSockets.delete(socket))
  })

  return {
    server,
    events,
    files,
    bootId,
    announceRestart() {
      events.broadcast(RESTARTING_EVENT, { bootId })
    },
    listen(port, host) {
      return new Promise((resolve, reject) => {
        const onError = (error: Error): void => reject(error)
        server.once('error', onError)
        server.listen(port, host, () => {
          server.off('error', onError)
          resolve(server.address() as AddressInfo)
        })
      })
    },
    close() {
      closing = true
      stopBroadcasts()
      stopPreviews()
      events.closeAll()
      files?.close()
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
        for (const socket of idleSockets) socket.destroy()
        server.closeIdleConnections()
      })
    }
  }
}
