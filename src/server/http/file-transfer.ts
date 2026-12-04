import { randomBytes } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync
} from 'node:fs'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { writeZipFile } from '../../main/zip-writer'
import { createDialogScope, type DialogScope } from '../electron-shim/dialog'
import { fileExtension, safeFileName } from '../file-names'
import { HttpError, sendJson } from './invoke'

// Uploads and downloads that stand in for the desktop's file dialogs (see ../electron-shim/dialog).
//
//   POST /api/upload?name=<file name>   body = the file (application/octet-stream), streamed to
//                                       disk; answers { id, name, size }
//   GET  /api/download/<token>          the file a save dialog produced, once, then deleted
//
// An invoke names its uploads in `x-nais-files: <id>,<id>` and asks for downloads with
// `x-nais-download: 1`. Every file lives under <temp>/web-files, which is emptied at start.
// Uploads not used within the time limit, and downloads not fetched, are deleted.

export const FILES_HEADER = 'x-nais-files'
export const DOWNLOAD_HEADER = 'x-nais-download'
export const DEFAULT_UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024
export const MAX_FILES_PER_REQUEST = 200
const DEFAULT_TTL_MS = 30 * 60 * 1000
const SWEEP_INTERVAL_MS = 60 * 1000
const ID = /^[0-9a-f]{32}$/

/**
 * Channels whose folder pick is answered with an export folder that is zipped into a download.
 * Any other folder pick (the image save location) stays cancelled: a temporary folder would be
 * remembered there and then deleted.
 */
export const FOLDER_EXPORT_CHANNELS: ReadonlySet<string> = new Set([
  'library:export',
  'library:exportStack'
])

export interface DownloadInfo {
  token: string
  name: string
  size: number
}

interface Upload {
  dir: string
  path: string
  clientId: string | null
  expiresAt: number
}

interface Download {
  dir: string
  path: string
  name: string
  size: number
  expiresAt: number
}

/** The dialog scope of one invoke and what to do with its files afterwards. */
export interface FileSession {
  readonly scope: DialogScope
  /** After the handler returned: turns saved files and export folders into downloads. */
  finish(): Promise<DownloadInfo[]>
  /** After the handler failed: deletes everything the request brought or produced. */
  discard(): void
}

const newId = (): string => randomBytes(16).toString('hex')

/**
 * Streams the request body into a new file, failing with HttpError(413) past `limit` bytes.
 * The request itself is never destroyed, so a 413 answer can still reach the client.
 */
function receiveFile(req: IncomingMessage, path: string, limit: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(path, { flags: 'wx' })
    let size = 0
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      req.unpipe(out)
      out.destroy()
      reject(error)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) fail(new HttpError(413, `File is larger than ${limit} bytes`))
    })
    req.on('error', fail)
    req.on('close', () => {
      if (!req.complete) fail(new Error('The upload was interrupted'))
    })
    out.on('error', fail)
    out.on('finish', () => {
      if (settled) return
      settled = true
      resolve(size)
    })
    req.pipe(out)
  })
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch (error) {
    console.warn(`NAIS3 server: could not remove ${path}:`, error)
  }
}

const CONTENT_TYPES: Record<string, string> = {
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp'
}

/** `attachment` with an ASCII fallback name and the exact UTF-8 name (RFC 6266 / 5987). */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/**
 * Name for the zip of an export folder. Library exports name their files `<prefix>_001.png`;
 * when every file shares the prefix (a stack export), the zip is named after it.
 */
export function exportZipName(files: string[]): string {
  const prefixes = new Set(files.map((file) => /^(.+)_\d{3,}(?:-\d+)?\.[^.]+$/.exec(file)?.[1]))
  const [only] = prefixes
  return prefixes.size === 1 && only
    ? `${safeFileName(only, 'nais3-library')}.zip`
    : 'nais3-library.zip'
}

export class FileTransfer {
  readonly root: string
  private readonly uploadDir: string
  private readonly downloadDir: string
  private readonly requestDir: string
  private readonly uploads = new Map<string, Upload>()
  private readonly downloads = new Map<string, Download>()
  private readonly sweepTimer: NodeJS.Timeout

  constructor(
    tempDir: string,
    readonly options: { uploadLimit?: number; ttlMs?: number; now?: () => number } = {}
  ) {
    this.root = join(tempDir, 'web-files')
    this.uploadDir = join(this.root, 'uploads')
    this.downloadDir = join(this.root, 'downloads')
    this.requestDir = join(this.root, 'requests')
    // Left over from a previous run: nobody holds their ids any more
    removeQuietly(this.root)
    for (const dir of [this.uploadDir, this.downloadDir, this.requestDir]) {
      mkdirSync(dir, { recursive: true })
    }
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS)
    this.sweepTimer.unref()
  }

  private get uploadLimit(): number {
    return this.options.uploadLimit ?? DEFAULT_UPLOAD_LIMIT
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private expiry(): number {
    return this.now() + (this.options.ttlMs ?? DEFAULT_TTL_MS)
  }

  get pendingUploads(): number {
    return this.uploads.size
  }

  get pendingDownloads(): number {
    return this.downloads.size
  }

  /** Deletes uploads nobody used and downloads nobody fetched in time. */
  sweep(): void {
    const now = this.now()
    for (const [id, upload] of this.uploads) {
      if (upload.expiresAt > now) continue
      this.uploads.delete(id)
      removeQuietly(upload.dir)
    }
    for (const [token, download] of this.downloads) {
      if (download.expiresAt > now) continue
      this.downloads.delete(token)
      removeQuietly(download.dir)
    }
  }

  close(): void {
    clearInterval(this.sweepTimer)
    this.uploads.clear()
    this.downloads.clear()
    removeQuietly(this.root)
  }

  // ── POST /api/upload ───────────────────────────────────────────────

  async handleUpload(req: IncomingMessage, res: ServerResponse, search: string): Promise<void> {
    // Not a type a form can send, so a cross-site page cannot post here without a preflight
    const type = (headerValue(req.headers['content-type']) ?? '').split(';')[0].trim().toLowerCase()
    if (type !== 'application/octet-stream') {
      req.resume()
      sendJson(res, 415, { error: 'Content-Type must be application/octet-stream' })
      return
    }
    const limit = this.uploadLimit
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      res.setHeader('connection', 'close')
      req.resume()
      sendJson(res, 413, { error: `File is larger than ${limit} bytes` })
      return
    }

    const name = safeFileName(new URLSearchParams(search).get('name') ?? '')
    const id = newId()
    const dir = join(this.uploadDir, id)
    const path = join(dir, name)
    mkdirSync(dir, { recursive: true })

    let size = 0
    try {
      size = await receiveFile(req, path, limit)
    } catch (error) {
      removeQuietly(dir)
      if (error instanceof HttpError) {
        res.setHeader('connection', 'close')
        req.resume()
        sendJson(res, error.status, { error: error.message })
      } else if (!res.destroyed) {
        // The client went away mid-upload; nothing is left behind
        sendJson(res, 400, { error: 'Upload did not complete' })
      }
      return
    }

    const clientId = headerValue(req.headers['x-nais-client'])
    this.uploads.set(id, {
      dir,
      path,
      clientId: clientId && clientId.length > 0 ? clientId : null,
      expiresAt: this.expiry()
    })
    sendJson(res, 200, { id, name, size })
  }

  // ── GET /api/download/<token> ──────────────────────────────────────

  async handleDownload(res: ServerResponse, token: string): Promise<void> {
    const download = ID.test(token) ? this.downloads.get(token) : undefined
    if (!download) {
      sendJson(res, 404, { error: 'Download not found or already used' })
      return
    }
    // One use: a second request (or a replay) finds nothing
    this.downloads.delete(token)
    const stream = createReadStream(download.path)
    const cleanup = (): void => {
      stream.destroy()
      removeQuietly(download.dir)
    }
    res.once('close', cleanup)
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[fileExtension(download.name)] ?? 'application/octet-stream',
      'content-length': String(download.size),
      'content-disposition': contentDisposition(download.name),
      'cache-control': 'no-store'
    })
    try {
      await pipeline(stream, res)
    } catch {
      // The browser cancelled the download; the file is gone either way
    }
  }

  // ── invoke sessions ────────────────────────────────────────────────

  /**
   * The dialog scope for one invoke, from its headers. Throws HttpError(400) for upload ids this
   * server does not hold for this client (unknown, already used, or expired). The uploads are
   * taken out of the table at once, so a second request naming them fails.
   */
  openSession(req: IncomingMessage, channel: string): FileSession | null {
    const filesHeader = headerValue(req.headers[FILES_HEADER])?.trim() ?? ''
    const wantsDownload = headerValue(req.headers[DOWNLOAD_HEADER]) === '1'
    if (!filesHeader && !wantsDownload) return null

    const ids = filesHeader ? filesHeader.split(',').map((value) => value.trim()) : []
    if (ids.length > MAX_FILES_PER_REQUEST) {
      throw new HttpError(400, `At most ${MAX_FILES_PER_REQUEST} files per request`)
    }
    const clientId = headerValue(req.headers['x-nais-client']) ?? null
    const taken: Upload[] = []
    for (const id of ids) {
      const upload = ID.test(id) ? this.uploads.get(id) : undefined
      const usable =
        upload &&
        upload.expiresAt > this.now() &&
        (upload.clientId === null || upload.clientId === clientId) &&
        !taken.includes(upload)
      if (!usable) throw new HttpError(400, `Unknown or expired upload '${id}'`)
      taken.push(upload)
    }
    for (const id of ids) this.uploads.delete(id)

    const workDir = wantsDownload ? join(this.requestDir, newId()) : null
    if (workDir) mkdirSync(workDir, { recursive: true })
    const scope = createDialogScope({
      files: taken.map((upload) => upload.path),
      saveDir: workDir,
      allowFolder: wantsDownload && FOLDER_EXPORT_CHANNELS.has(channel)
    })
    const dropInputs = (): void => {
      for (const upload of taken) removeQuietly(upload.dir)
      if (workDir) removeQuietly(workDir)
    }

    return {
      scope,
      discard: dropInputs,
      finish: async () => {
        try {
          const result: DownloadInfo[] = []
          for (const path of scope.saved) {
            const download = await this.adoptFile(path)
            if (download) result.push(download)
          }
          for (const folder of scope.folders) {
            const download = await this.zipFolder(folder)
            if (download) result.push(download)
          }
          return result
        } finally {
          dropInputs()
        }
      }
    }
  }

  /** Moves a file a handler saved into its own download folder. null if nothing was written. */
  private async adoptFile(path: string): Promise<DownloadInfo | null> {
    let size: number
    try {
      const info = await stat(path)
      if (!info.isFile()) return null
      size = info.size
    } catch {
      return null
    }
    const name = path.split(/[/\\]/).pop() ?? 'download'
    return this.register(name, size, (dest) => renameSync(path, dest))
  }

  /** Zips the files a handler exported into a folder. null if the folder stayed empty. */
  private async zipFolder(folder: string): Promise<DownloadInfo | null> {
    let files: string[]
    try {
      files = readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort()
    } catch {
      return null
    }
    if (files.length === 0) return null
    const name = exportZipName(files)
    const zipPath = join(folder, '..', `${newId()}.zip`)
    await writeZipFile(zipPath, async (zip) => {
      for (const file of files) {
        // Images are already compressed
        await zip.addFile(file, join(folder, file), { compress: false })
      }
    })
    const size = (await stat(zipPath)).size
    return this.register(name, size, (dest) => renameSync(zipPath, dest))
  }

  private register(name: string, size: number, place: (dest: string) => void): DownloadInfo {
    const token = newId()
    const dir = join(this.downloadDir, token)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, name)
    try {
      place(path)
    } catch (error) {
      removeQuietly(dir)
      throw error
    }
    this.downloads.set(token, { dir, path, name, size, expiresAt: this.expiry() })
    return { token, name, size }
  }
}
