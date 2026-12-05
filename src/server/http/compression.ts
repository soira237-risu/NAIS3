import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, brotliCompressSync, constants, gzip, gzipSync } from 'node:zlib'

// Response compression. `tailscale serve` passes bodies through as they are, so without this every
// script, stylesheet and JSON answer crosses the phone's network uncompressed.
//
// - The built web client is compressed once at build time (precompressDir, run by
//   vite.server-client.config.ts): `x.js.br` and `x.js.gz` sit next to `x.js` and static-files.ts
//   picks one per request, so the NAS never spends CPU on them.
// - JSON answers of /api/invoke are compressed per response (compressJson), with fast settings.

export type Encoding = 'br' | 'gzip'

/** Files worth compressing: text formats. Images, fonts (woff2) and archives are already packed. */
const COMPRESSIBLE = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.webmanifest',
  '.svg',
  '.txt',
  '.wasm'
])

/** Bodies smaller than this gain less than the header that announces the encoding costs. */
export const MIN_COMPRESS_BYTES = 1024

export const ENCODING_SUFFIX: Record<Encoding, string> = { br: '.br', gzip: '.gz' }

export function isCompressiblePath(path: string): boolean {
  return COMPRESSIBLE.has(extname(path).toLowerCase())
}

/**
 * The encodings a client accepts, best first (br before gzip). `q=0` refuses one; `*` stands for
 * any encoding not named. An absent or empty header accepts none.
 */
export function acceptedEncodings(header: string | string[] | undefined): Encoding[] {
  const value = Array.isArray(header) ? header.join(',') : (header ?? '')
  const weights = new Map<string, number>()
  for (const part of value.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';')
    if (!name) continue
    let q = 1
    for (const param of params) {
      const [key, raw] = param.trim().split('=')
      if (key === 'q') {
        const parsed = Number(raw)
        q = Number.isFinite(parsed) ? parsed : 0
      }
    }
    weights.set(name, q)
  }
  const weight = (name: Encoding): number => weights.get(name) ?? weights.get('*') ?? 0
  return (['br', 'gzip'] as const).filter((name) => weight(name) > 0)
}

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

/**
 * Compresses a response body on the server's thread pool. Fast settings (brotli 4, gzip 6): an
 * answer is compressed once and sent once, so build-time levels would only add latency.
 */
export function compressBody(body: Buffer, encoding: Encoding): Promise<Buffer> {
  return encoding === 'br'
    ? brotliAsync(body, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 4,
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_SIZE_HINT]: body.length
        }
      })
    : gzipAsync(body, { level: 6 })
}

/**
 * Sends a JSON text, compressed when the client accepts it and the body is large enough.
 * `Vary: Accept-Encoding` is set either way, since the answer depends on that header.
 */
export async function sendCompressedJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  text: string,
  extraHeaders: Record<string, string> = {}
): Promise<void> {
  const body = Buffer.from(text, 'utf-8')
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    vary: 'Accept-Encoding',
    ...extraHeaders
  }
  const encoding =
    body.length >= MIN_COMPRESS_BYTES
      ? acceptedEncodings(req.headers['accept-encoding'])[0]
      : undefined
  let payload: Buffer = body
  if (encoding) {
    const packed = await compressBody(body, encoding)
    if (packed.length < body.length) {
      payload = packed
      headers['content-encoding'] = encoding
    }
  }
  if (res.destroyed) return
  headers['content-length'] = String(payload.length)
  res.writeHead(status, headers)
  res.end(payload)
}

export interface PrecompressResult {
  files: number
  originalBytes: number
  brotliBytes: number
  gzipBytes: number
}

/**
 * Writes `.br` (quality 11) and `.gz` (level 9) next to every compressible file under `dir` that
 * is at least MIN_COMPRESS_BYTES and actually shrinks. Variants already there are rewritten.
 */
export function precompressDir(dir: string): PrecompressResult {
  const result: PrecompressResult = { files: 0, originalBytes: 0, brotliBytes: 0, gzipBytes: 0 }
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (!entry.isFile() || !isCompressiblePath(path)) continue
      if (statSync(path).size < MIN_COMPRESS_BYTES) continue
      const body = readFileSync(path)
      const br = brotliCompressSync(body, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_SIZE_HINT]: body.length
        }
      })
      const gz = gzipSync(body, { level: 9 })
      if (br.length >= body.length && gz.length >= body.length) continue
      if (br.length < body.length) writeFileSync(path + ENCODING_SUFFIX.br, br)
      if (gz.length < body.length) writeFileSync(path + ENCODING_SUFFIX.gzip, gz)
      result.files++
      result.originalBytes += body.length
      result.brotliBytes += Math.min(br.length, body.length)
      result.gzipBytes += Math.min(gz.length, body.length)
    }
  }
  walk(dir)
  return result
}
