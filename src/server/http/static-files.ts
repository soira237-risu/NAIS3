import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream'
import {
  acceptedEncodings,
  ENCODING_SUFFIX,
  isCompressiblePath,
  type Encoding
} from './compression'

// The built web client (out/server-client): Vite's hashed files under assets/ never change and
// are cached for a year; everything else (index.html first) is revalidated on every load so a
// new server image takes effect on the next refresh. Text files go out as the build's
// pre-compressed brotli or gzip copy when the browser accepts one (compression.ts).

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm'
}

const IMMUTABLE = 'public, max-age=31536000, immutable'
const REVALIDATE = 'no-cache'

type Found = { path: string; size: number; cache: string }

/**
 * Maps a URL path to a file under `root`. Returns 'forbidden' for paths that leave the root
 * (`..`, encoded or not, absolute or drive paths) and null when nothing is there. Paths without a
 * file extension fall back to index.html (the client is a single page).
 */
export async function resolveStatic(
  root: string,
  urlPath: string
): Promise<Found | 'forbidden' | 'bad-request' | null> {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath)
  } catch {
    return 'bad-request'
  }
  if (decoded.includes('\0')) return 'bad-request'
  const base = resolve(root)
  const segments = decoded.split(/[\\/]+/).filter(Boolean)
  if (segments.some((segment) => segment === '..' || /^[a-zA-Z]:$/.test(segment))) {
    return 'forbidden'
  }
  const target = resolve(base, ...segments)
  if (target !== base && !target.startsWith(base + sep)) return 'forbidden'

  const relativePath = segments.join('/')
  const file = await fileAt(target === base ? resolve(base, 'index.html') : target)
  if (file) {
    const cache = relativePath.startsWith('assets/') ? IMMUTABLE : REVALIDATE
    return { path: file.path, size: file.size, cache }
  }
  const last = segments.at(-1) ?? ''
  if (!extname(last)) {
    const index = await fileAt(resolve(base, 'index.html'))
    if (index) return { path: index.path, size: index.size, cache: REVALIDATE }
  }
  return null
}

/**
 * The build's pre-compressed copy (`x.js.br`, `x.js.gz`; see compression.ts) in the best encoding
 * the client accepts, or null to send the file as it is.
 */
async function compressedVariant(
  path: string,
  acceptEncoding: string | string[] | undefined
): Promise<{ path: string; size: number; encoding: Encoding } | null> {
  for (const encoding of acceptedEncodings(acceptEncoding)) {
    const variant = await fileAt(path + ENCODING_SUFFIX[encoding])
    if (variant) return { ...variant, encoding }
  }
  return null
}

async function fileAt(path: string): Promise<{ path: string; size: number } | null> {
  try {
    const info = await stat(path)
    if (info.isFile()) return { path, size: info.size }
    if (info.isDirectory()) return fileAt(resolve(path, 'index.html'))
  } catch {
    // missing or unreadable
  }
  return null
}

export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  root: string | null,
  urlPath: string
): Promise<void> {
  const found = root ? await resolveStatic(root, urlPath) : null
  if (found === 'forbidden' || found === 'bad-request' || found === null) {
    const status = found === 'forbidden' ? 403 : found === 'bad-request' ? 400 : 404
    const text =
      found === 'forbidden' ? 'forbidden' : found === 'bad-request' ? 'bad request' : 'not found'
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(text)
    return
  }
  const type = CONTENT_TYPES[extname(found.path).toLowerCase()] ?? 'application/octet-stream'
  const headers: Record<string, string> = {
    'content-type': type,
    'content-length': String(found.size),
    'cache-control': found.cache
  }
  let file = found.path
  if (isCompressiblePath(found.path)) {
    // The answer depends on Accept-Encoding even when no compressed copy is used
    headers['vary'] = 'Accept-Encoding'
    const variant = await compressedVariant(found.path, req.headers['accept-encoding'])
    if (variant) {
      file = variant.path
      headers['content-encoding'] = variant.encoding
      headers['content-length'] = String(variant.size)
    }
  }
  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  pipeline(createReadStream(file), res, () => {
    // Client went away or the file vanished mid-read; the response is already finished either way
  })
}
