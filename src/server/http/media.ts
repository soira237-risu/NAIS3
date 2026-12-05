import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable, pipeline } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { getProtocolHandler } from '../electron-shim/hub'
import { etagMatches } from '../electron-shim/net'

// GET /media?<query> is the desktop's `nais-image://local/?<query>`: the query is passed through
// untouched to the main process's own protocol handler, so its checks (images root, memory
// images, stored thumbnails) and its responses (403/404/410, cache headers) apply unchanged.
//
// Range: the handler fetches original files without forwarding request headers, so original
// images are always answered in full (200). Browsers load <img> sources in full anyway.

export const MEDIA_SCHEME = 'nais-image'
export const MEDIA_ORIGIN = `${MEDIA_SCHEME}://local/`

export async function serveMedia(
  req: IncomingMessage,
  res: ServerResponse,
  search: string
): Promise<void> {
  const handler = getProtocolHandler(MEDIA_SCHEME)
  if (!handler) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('media unavailable')
    return
  }
  const headers = new Headers()
  const range = req.headers.range
  if (typeof range === 'string') headers.set('range', range)

  let response: Response
  try {
    response = await handler(new Request(`${MEDIA_ORIGIN}${search}`, { method: 'GET', headers }))
  } catch (error) {
    console.error('NAIS3 server: media handler failed:', error)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('media error')
    }
    return
  }

  const outgoing: Record<string, string> = {}
  response.headers.forEach((value, name) => {
    outgoing[name] = value
  })
  // The file fetch advertises ranges, but the request's Range never reaches it (see above);
  // claiming support a full answer does not honour would mislead range-aware clients
  if (response.status !== 206) delete outgoing['accept-ranges']

  // Original files carry an ETag (electron-shim/net.ts) but no caching rule of their own. The
  // browser may keep them but must ask first; an unchanged file is then a 304 without a body
  // instead of the whole image again. Thumbnails keep their own immutable rule.
  const etag = outgoing['etag']
  if (etag && (response.status === 200 || response.status === 206)) {
    outgoing['cache-control'] ??= 'private, no-cache'
    const ifNoneMatch = req.headers['if-none-match']
    if (etagMatches(typeof ifNoneMatch === 'string' ? ifNoneMatch : undefined, etag)) {
      if (response.body) void response.body.cancel().catch(() => {})
      const notModified: Record<string, string> = {
        etag,
        'cache-control': outgoing['cache-control']
      }
      if (outgoing['last-modified']) notModified['last-modified'] = outgoing['last-modified']
      res.writeHead(304, notModified).end()
      return
    }
  }
  res.writeHead(response.status, outgoing)
  if (req.method === 'HEAD' || !response.body) {
    if (response.body) void response.body.cancel().catch(() => {})
    res.end()
    return
  }
  pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), res, () => {
    // A client that leaves early (scrolled past a thumbnail) cancels the read; nothing to report
  })
}
