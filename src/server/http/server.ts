import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { invoke, onBroadcast } from '../electron-shim/hub'
import { DEFAULT_BODY_LIMIT, handleInvoke, sendJson } from './invoke'
import { serveMedia } from './media'
import { isHostAllowed, isSameOriginRequest } from './security'
import { EventStreams, isValidClientId } from './sse'
import { serveStatic } from './static-files'

// HTTP transport for the server: the browser client's window.nais talks to the main process
// through these routes.
//
//   POST /api/invoke/:channel   ipcRenderer.invoke
//   GET  /api/events?client=id  ipcRenderer.on (server-sent events)
//   GET  /media?...             the nais-image:// protocol
//   GET  /healthz               200 once the main process has opened the database
//   GET  anything else          the built web client

export interface NaisHttpOptions {
  /** Built web client directory; null serves no static files. */
  staticDir: string | null
  /** Accepted Host values (NAIS_ALLOWED_HOSTS); null accepts any. */
  allowedHosts: string[] | null
  bodyLimit?: number
  keepAliveMs?: number
}

export interface NaisHttpServer {
  readonly server: Server
  readonly events: EventStreams
  listen(port: number, host: string): Promise<AddressInfo>
  /** Ends event streams, stops accepting requests and closes idle connections. */
  close(): Promise<void>
}

const INVOKE_PREFIX = '/api/invoke/'

function splitUrl(raw: string | undefined): { path: string; search: string } {
  const url = raw ?? '/'
  const query = url.indexOf('?')
  return query < 0
    ? { path: url, search: '' }
    : { path: url.slice(0, query), search: url.slice(query) }
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('allow', allow)
  sendJson(res, 405, { error: 'Method not allowed' })
}

async function healthz(res: ServerResponse): Promise<void> {
  try {
    const status = (await invoke('db:status', [])) as { version?: unknown } | undefined
    if (typeof status?.version === 'number' && status.version > 0) {
      sendJson(res, 200, { ok: true, dbVersion: status.version })
      return
    }
    sendJson(res, 503, { ok: false, error: 'database is not open' })
  } catch (error) {
    sendJson(res, 503, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

export function createNaisHttpServer(options: NaisHttpOptions): NaisHttpServer {
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT
  const events = new EventStreams(options.keepAliveMs)
  const stopBroadcasts = onBroadcast((channel, args) => events.broadcast(channel, args[0]))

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
      if (!isSameOriginRequest(req)) {
        req.resume()
        sendJson(res, 403, { error: 'Origin not allowed' })
        return
      }
      await handleInvoke(req, res, path.slice(INVOKE_PREFIX.length), {
        bodyLimit,
        senderFor: (clientId) =>
          isValidClientId(clientId) ? events.senderFor(clientId) : undefined
      })
      return
    }

    if (method !== 'GET' && method !== 'HEAD') {
      req.resume()
      return methodNotAllowed(res, 'GET, HEAD')
    }

    if (path === '/api/events') {
      if (!isSameOriginRequest(req)) {
        sendJson(res, 403, { error: 'Origin not allowed' })
        return
      }
      const client = new URLSearchParams(search).get('client')
      events.open(req, res, isValidClientId(client) ? client : null)
      return
    }
    if (path === '/api' || path.startsWith('/api/')) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    if (path === '/media') return serveMedia(req, res, search)
    if (path === '/healthz') return healthz(res)

    // The page itself must not be framed by another site
    res.setHeader('x-frame-options', 'DENY')
    return serveStatic(req, res, options.staticDir, path)
  }

  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      console.error('NAIS3 server: request failed:', error)
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' })
      else res.destroy()
    })
  })

  return {
    server,
    events,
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
      stopBroadcasts()
      events.closeAll()
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
        server.closeIdleConnections()
      })
    }
  }
}
