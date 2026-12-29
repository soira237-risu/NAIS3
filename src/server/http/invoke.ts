import type { IncomingMessage, ServerResponse } from 'node:http'
import { runInDialogScope } from '../electron-shim/dialog'
import { getHandler, invoke, type IpcSender } from '../electron-shim/hub'
import { sendCompressedJson } from './compression'
import type { DownloadInfo, FileSession, FileTransfer } from './file-transfer'
import {
  isThumbHash,
  MAX_THUMB_HASHES,
  pickThumbs,
  THUMB_CHANNELS,
  THUMB_REFS_HEADER,
  withThumbRefs
} from './thumb-refs'

// POST /api/invoke/<channel>: the body is the request value (empty body = undefined) and the
// answer is `{ "result": value }`, or `{}` when the handler returned undefined, or
// `{ "error": message }` with 404 (no such channel) / 500 (the handler threw).
// A request that brings uploads or asks for downloads (see ./file-transfer) runs its handler in a
// dialog scope; files the handler saved are listed as `"downloads": [{ token, name, size }]`.

export const DEFAULT_BODY_LIMIT = 64 * 1024 * 1024
const CHANNEL = /^[A-Za-z0-9:._-]{1,128}$/

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store'
  })
  res.end(text)
}

/** Reads the whole request body, failing with 413 past `limit` bytes. */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      reject(new HttpError(413, `Request body is larger than ${limit} bytes`))
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let failed = false
    req.on('data', (chunk: Buffer) => {
      if (failed) return
      total += chunk.length
      if (total > limit) {
        failed = true
        chunks.length = 0
        reject(new HttpError(413, `Request body is larger than ${limit} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks, total))
    })
    req.on('error', (error) => {
      if (!failed) {
        failed = true
        reject(error)
      }
    })
  })
}

function isJsonContentType(value: string | undefined): boolean {
  return (value ?? '').split(';')[0].trim().toLowerCase() === 'application/json'
}

export async function handleInvoke(
  req: IncomingMessage,
  res: ServerResponse,
  encodedChannel: string,
  options: {
    bodyLimit: number
    senderFor: (clientId: string) => IpcSender | undefined
    files?: FileTransfer
    /** The handler finished without an error */
    onInvoked?: (channel: string, request: unknown, clientId: string | undefined) => void
  }
): Promise<void> {
  let channel: string
  try {
    channel = decodeURIComponent(encodedChannel)
  } catch {
    channel = ''
  }
  if (!CHANNEL.test(channel) || !getHandler(channel)) {
    req.resume()
    sendJson(res, 404, { error: `No handler registered for '${channel || encodedChannel}'` })
    return
  }
  // A JSON body cannot be sent cross-site without a CORS preflight, which is never approved
  if (!isJsonContentType(req.headers['content-type'])) {
    req.resume()
    sendJson(res, 415, { error: 'Content-Type must be application/json' })
    return
  }

  let request: unknown
  try {
    const body = await readBody(req, options.bodyLimit)
    const text = body.toString('utf-8')
    request = text.trim() === '' ? undefined : JSON.parse(text)
  } catch (error) {
    if (error instanceof HttpError) {
      // Let the client finish sending so it can read the answer, then drop the connection
      res.setHeader('connection', 'close')
      req.resume()
      sendJson(res, error.status, { error: error.message })
    } else if (error instanceof SyntaxError) {
      sendJson(res, 400, { error: `Invalid JSON body: ${error.message}` })
    } else {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  const clientId = req.headers['x-nais-client']
  const sender = typeof clientId === 'string' ? options.senderFor(clientId) : undefined

  let session: FileSession | null
  try {
    session = options.files?.openSession(req, channel) ?? null
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    sendJson(res, error.status, { error: error.message })
    return
  }

  let result: unknown
  try {
    const call = (): Promise<unknown> =>
      invoke(channel, request === undefined ? [] : [request], sender)
    result = await (session ? runInDialogScope(session.scope, call) : call())
  } catch (error) {
    session?.discard()
    console.error(`NAIS3 server: '${channel}' failed:`, error)
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  options.onInvoked?.(channel, request, typeof clientId === 'string' ? clientId : undefined)

  let downloads: DownloadInfo[] = []
  if (session) {
    try {
      downloads = await session.finish()
    } catch (error) {
      console.error(`NAIS3 server: could not prepare the '${channel}' download:`, error)
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      return
    }
  }

  if (res.destroyed) return
  // Card lists: thumbnails the client already keeps go out as references (./thumb-refs)
  const extraHeaders: Record<string, string> = {}
  if (req.headers[THUMB_REFS_HEADER] === '1' && THUMB_CHANNELS.has(channel)) {
    result = withThumbRefs(result).result
    extraHeaders[THUMB_REFS_HEADER] = '1'
  }
  let text: string
  try {
    // { result: undefined } serializes as {} — the client reads a missing key as undefined
    text = JSON.stringify(downloads.length > 0 ? { result, downloads } : { result })
  } catch (error) {
    sendJson(res, 500, {
      error: `Could not serialize the '${channel}' result: ${error instanceof Error ? error.message : String(error)}`
    })
    return
  }
  await sendCompressedJson(req, res, 200, text, extraHeaders)
}

/**
 * POST /api/thumbs { channel, hashes }: the thumbnails a client is missing after a list answered
 * with references. The list is read again; hashes no longer in it are left out of the answer.
 */
export async function handleThumbs(
  req: IncomingMessage,
  res: ServerResponse,
  bodyLimit: number
): Promise<void> {
  if (!isJsonContentType(req.headers['content-type'])) {
    req.resume()
    sendJson(res, 415, { error: 'Content-Type must be application/json' })
    return
  }
  let request: { channel?: unknown; hashes?: unknown }
  try {
    request = JSON.parse((await readBody(req, bodyLimit)).toString('utf-8')) ?? {}
  } catch (error) {
    if (error instanceof HttpError) {
      res.setHeader('connection', 'close')
      req.resume()
      sendJson(res, error.status, { error: error.message })
    } else {
      sendJson(res, 400, { error: 'Invalid JSON body' })
    }
    return
  }
  const { channel, hashes } = request
  if (typeof channel !== 'string' || !THUMB_CHANNELS.has(channel)) {
    sendJson(res, 400, { error: 'Unknown thumbnail channel' })
    return
  }
  if (!Array.isArray(hashes) || hashes.length > MAX_THUMB_HASHES || !hashes.every(isThumbHash)) {
    sendJson(res, 400, { error: 'Invalid thumbnail hashes' })
    return
  }
  let result: unknown
  try {
    result = await invoke(channel, [])
  } catch (error) {
    console.error(`NAIS3 server: '${channel}' failed for thumbnails:`, error)
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    return
  }
  const thumbs = pickThumbs(result, new Set(hashes))
  await sendCompressedJson(req, res, 200, JSON.stringify({ thumbs }))
}
