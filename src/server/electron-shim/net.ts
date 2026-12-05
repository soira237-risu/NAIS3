import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  addPrivilegedSchemes,
  getProtocolHandler,
  registerProtocolHandler,
  removeProtocolHandler,
  type ProtocolHandler
} from './hub'

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8'
}

type ByteRange = { start: number; end: number }

/**
 * Validator for a file's current bytes: size and modification time, like most static servers.
 * A file rewritten in place gets a new one, so a browser never reuses a stale copy.
 */
export function fileEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`
}

/** If-None-Match against an ETag: weak comparison, a list, or `*` (RFC 9110 13.1.2). */
export function etagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false
  if (ifNoneMatch.trim() === '*') return true
  const bare = (tag: string): string => tag.trim().replace(/^W\//, '')
  return ifNoneMatch.split(',').some((tag) => bare(tag) === bare(etag))
}

/** Parses a single `bytes=` range. null = not satisfiable, undefined = no usable range header. */
function parseRange(header: string | null, size: number): ByteRange | null | undefined {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return undefined
  let start: number
  let end: number
  if (!match[1]) {
    // suffix range: the last N bytes
    const suffix = Number(match[2])
    if (suffix === 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  }
  if (start >= size || start > end) return null
  return { start, end }
}

async function fetchFile(url: string, init?: RequestInit): Promise<Response> {
  const path = fileURLToPath(url)
  let size: number
  let mtimeMs: number
  try {
    const info = await stat(path)
    if (!info.isFile()) return new Response('not found', { status: 404 })
    size = info.size
    mtimeMs = info.mtimeMs
  } catch {
    return new Response('not found', { status: 404 })
  }
  const etag = fileEtag(size, mtimeMs)
  const headers = new Headers({
    'content-type': MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'accept-ranges': 'bytes',
    etag,
    'last-modified': new Date(mtimeMs).toUTCString()
  })
  const requestHeaders = new Headers(init?.headers)
  // The caller already has these bytes: answer without opening the file
  if (etagMatches(requestHeaders.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers })
  }
  const range = parseRange(requestHeaders.get('range'), size)
  if (range === null) {
    headers.set('content-range', `bytes */${size}`)
    return new Response(null, { status: 416, headers })
  }
  const { start, end } = range ?? { start: 0, end: size - 1 }
  headers.set('content-length', String(size === 0 ? 0 : end - start + 1))
  if (range) headers.set('content-range', `bytes ${start}-${end}/${size}`)
  if (init?.method === 'HEAD' || size === 0) {
    return new Response(null, { status: range ? 206 : 200, headers })
  }
  const body = Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream<Uint8Array>
  return new Response(body, { status: range ? 206 : 200, headers })
}

export const net = {
  /** file:// is served from disk (with Range support); everything else goes to the global fetch. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith('file:')) {
      const merged: RequestInit =
        input instanceof Request
          ? { method: input.method, headers: input.headers, ...init }
          : (init ?? {})
      return fetchFile(url, merged)
    }
    return fetch(input, init)
  },
  isOnline(): boolean {
    return true
  }
}

export const protocol = {
  registerSchemesAsPrivileged(schemes: { scheme: string }[]): void {
    addPrivilegedSchemes(schemes.map((entry) => entry.scheme))
  },
  handle(scheme: string, handler: ProtocolHandler): void {
    registerProtocolHandler(scheme, handler)
  },
  unhandle(scheme: string): void {
    removeProtocolHandler(scheme)
  },
  isProtocolHandled(scheme: string): boolean {
    return getProtocolHandler(scheme) !== undefined
  }
}
