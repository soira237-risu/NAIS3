import type { IpcInvokeMap } from '@shared/types'

// File dialogs for the web client of the NAIS3 server. The server cannot open a file dialog in
// the browser, so for the channels below the client does the dialog's part:
//
// - Open channels: the browser's file picker opens first, inside the user's click (browsers, iOS
//   Safari above all, open it only there). The picked files are uploaded to /api/upload and the
//   channel is invoked with their ids in `x-nais-files`; the server's dialog answers with them.
//   If the user cancels, the server is not asked and the channel's own "cancelled" answer is
//   returned.
// - Save channels: invoked with `x-nais-download: 1`; the server's save dialog writes into a
//   temporary file, and each file listed in the answer's `downloads` is fetched once from
//   /api/download/<token>. Library exports (a folder on the desktop) arrive as one zip.
// - Images: `images:saveAs` downloads the image from /media, `images:saveBase64As` saves the
//   given data, both without the server's dialog.
//
// `settings:pickSaveDir` is not here: the save location is fixed by the server's volume, and the
// server answers that folder pick with a cancel.

type InvokeChannel = keyof IpcInvokeMap

export const FILES_HEADER = 'x-nais-files'
export const DOWNLOAD_HEADER = 'x-nais-download'
/** Upload ids per invoke; larger picks are sent in several invokes (the header has a size limit). */
export const FILES_PER_INVOKE = 100

/** Browser side effects, replaceable in tests. */
export interface FileIo {
  /**
   * Opens the file picker. Must be called synchronously from the click that asked for it; it
   * resolves with the picked files, or none when the user cancelled.
   */
  pickFiles(options: { accept: string; multiple: boolean }): Promise<File[]>
  /** Saves data under a file name (a download). */
  saveBlob(blob: Blob, name: string): void
  /** Downloads a same-origin URL that answers with an attachment. */
  saveUrl(url: string, name: string): void
}

export interface DownloadInfo {
  token: string
  name: string
  size: number
}

/** What a file channel adds to one invoke: extra headers, and the whole answer body to read. */
export interface RemoteTransfer {
  headers?: Record<string, string>
  onBody?: (body: Record<string, unknown>) => void
  /** The HTTP answer, before its body is read (response headers) */
  onResponse?: (response: Response) => void
}

export type RemoteInvoke = (request: unknown, transfer?: RemoteTransfer) => Promise<unknown>
export type FileChannelHandler = (request: unknown, remote: RemoteInvoke) => Promise<unknown>

const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp'

interface OpenChannel {
  accept: string
  multiple: boolean
  /** The answer the server gives when its dialog is cancelled. */
  canceled: () => unknown
  /** `{ count }` answers of several invokes add up (picks larger than FILES_PER_INVOKE). */
  counts?: boolean
}

/** Open dialogs, with the extensions and selection mode of the desktop dialog. */
export const OPEN_CHANNELS = {
  'chars:pickThumbnail': {
    accept: '.png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif',
    multiple: false,
    canceled: (): IpcInvokeMap['chars:pickThumbnail']['res'] => ({ thumbnail: null })
  },
  'frags:importTxt': {
    accept: '.txt,.zip,text/plain,application/zip',
    multiple: true,
    canceled: (): IpcInvokeMap['frags:importTxt']['res'] => ({ count: 0 }),
    counts: true
  },
  'backup:import': {
    accept: '.nais,.json,application/json',
    multiple: false,
    canceled: (): IpcInvokeMap['backup:import']['res'] => ({ canceled: true })
  },
  'library:import': {
    accept: IMAGE_ACCEPT,
    multiple: true,
    canceled: (): IpcInvokeMap['library:import']['res'] => ({ count: 0 }),
    counts: true
  },
  'vibes:add': {
    accept: IMAGE_ACCEPT,
    multiple: true,
    canceled: (): IpcInvokeMap['vibes:add']['res'] => ({ count: 0 }),
    counts: true
  },
  'crefs:add': {
    accept: IMAGE_ACCEPT,
    multiple: true,
    canceled: (): IpcInvokeMap['crefs:add']['res'] => ({ count: 0 }),
    counts: true
  },
  'scenes:importJson': {
    accept: '.json,application/json',
    multiple: false,
    canceled: (): IpcInvokeMap['scenes:importJson']['res'] => ({ count: 0, canceled: true })
  }
} satisfies Partial<Record<InvokeChannel, OpenChannel>>

/** Save dialogs (and the library's folder exports), answered with downloads. */
export const SAVE_CHANNELS = [
  'frags:exportTxt',
  'frags:exportAll',
  'backup:export',
  'backup:exportLegacy',
  'scenes:exportJson',
  'scenes:exportZip',
  'scenes:bulkExportZip',
  'library:export',
  'library:exportStack'
] as const satisfies readonly InvokeChannel[]

const MEMORY_PREFIX = 'memory://'

/** File name part of a server path (either separator). */
export function pathFileName(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || 'image.png'
}

/** Decodes base64 (optionally a data URL) into bytes. */
export function base64Bytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/^data:[^,]+,/, ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function readDownloads(body: Record<string, unknown>): DownloadInfo[] {
  if (!Array.isArray(body.downloads)) return []
  return body.downloads.filter(
    (entry): entry is DownloadInfo =>
      !!entry &&
      typeof (entry as DownloadInfo).token === 'string' &&
      /^[0-9a-f]{32}$/.test((entry as DownloadInfo).token) &&
      typeof (entry as DownloadInfo).name === 'string'
  )
}

export interface FileChannelEnv {
  fetch: typeof fetch
  clientId: string
  io: FileIo
  now?: () => number
}

/** The file channel handlers, keyed by channel. */
export function createFileChannels(env: FileChannelEnv): Map<string, FileChannelHandler> {
  const now = env.now ?? Date.now
  const channels = new Map<string, FileChannelHandler>()

  async function upload(file: File): Promise<string> {
    const response = await env.fetch(`/api/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-nais-client': env.clientId },
      body: file
    })
    let body: { id?: unknown; error?: unknown } | null = null
    try {
      body = (await response.json()) as { id?: unknown; error?: unknown }
    } catch {
      body = null
    }
    if (!response.ok || typeof body?.id !== 'string') {
      const reason = typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`
      throw new Error(`Upload of ${file.name} failed: ${reason}`)
    }
    return body.id
  }

  for (const [channel, spec] of Object.entries(OPEN_CHANNELS) as [string, OpenChannel][]) {
    channels.set(channel, (request, remote) => {
      // Before any await: the picker needs the click's user activation
      const picked = env.io.pickFiles({ accept: spec.accept, multiple: spec.multiple })
      return (async () => {
        const files = await picked
        if (files.length === 0) return spec.canceled()
        const batches: File[][] = []
        const all = spec.multiple ? files : files.slice(0, 1)
        for (let i = 0; i < all.length; i += FILES_PER_INVOKE) {
          batches.push(all.slice(i, i + FILES_PER_INVOKE))
        }
        let total = 0
        let last: unknown
        for (const batch of batches) {
          const ids: string[] = []
          for (const file of batch) ids.push(await upload(file))
          last = await remote(request, { headers: { [FILES_HEADER]: ids.join(',') } })
          if (spec.counts) total += (last as { count?: number } | undefined)?.count ?? 0
        }
        return spec.counts ? { ...(last as object), count: total } : last
      })()
    })
  }

  for (const channel of SAVE_CHANNELS) {
    channels.set(channel, async (request, remote) => {
      let downloads: DownloadInfo[] = []
      const result = await remote(request, {
        headers: { [DOWNLOAD_HEADER]: '1' },
        onBody: (body) => {
          downloads = readDownloads(body)
        }
      })
      for (const download of downloads) {
        env.io.saveUrl(`/api/download/${download.token}`, download.name)
      }
      return result
    })
  }

  channels.set('images:saveAs', async (request) => {
    const { filePath } = request as IpcInvokeMap['images:saveAs']['req']
    const memory = filePath.startsWith(MEMORY_PREFIX)
    const response = await env.fetch(`/media?path=${encodeURIComponent(filePath)}`)
    // 403 outside the image folder, 410 for an expired in-memory image: the desktop saves nothing
    if (!response.ok) return { saved: false }
    // An expired in-memory image answers with its stored thumbnail, not the PNG original
    if (memory && !(response.headers.get('content-type') ?? '').startsWith('image/png')) {
      return { saved: false }
    }
    const blob = await response.blob()
    env.io.saveBlob(blob, memory ? `NAIS3_${now()}.png` : pathFileName(filePath))
    return { saved: true } satisfies IpcInvokeMap['images:saveAs']['res']
  })

  channels.set('images:saveBase64As', async (request) => {
    const { base64, defaultName } = request as IpcInvokeMap['images:saveBase64As']['req']
    const blob = new Blob([base64Bytes(base64)], { type: 'image/png' })
    env.io.saveBlob(blob, defaultName ?? `NAIS3_${now()}.png`)
    return { saved: true } satisfies IpcInvokeMap['images:saveBase64As']['res']
  })

  return channels
}

/** FileIo for a real page. */
export function createBrowserFileIo(doc: Document): FileIo {
  function clickLink(href: string, name: string): void {
    const anchor = doc.createElement('a')
    anchor.href = href
    anchor.download = name
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    doc.body.append(anchor)
    anchor.click()
    anchor.remove()
  }

  return {
    pickFiles({ accept, multiple }) {
      return new Promise((resolve) => {
        const input = doc.createElement('input')
        input.type = 'file'
        input.accept = accept
        input.multiple = multiple
        input.style.display = 'none'
        let settled = false
        const settle = (files: File[]): void => {
          if (settled) return
          settled = true
          input.remove()
          resolve(files)
        }
        input.addEventListener('change', () => settle(Array.from(input.files ?? [])))
        input.addEventListener('cancel', () => settle([]))
        // Some mobile browsers deliver change only to an input that is in the document
        doc.body.append(input)
        input.click()
      })
    },
    saveBlob(blob, name) {
      const url = URL.createObjectURL(blob)
      clickLink(url, name)
      // The download reads the blob after the click returns; release it later
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    },
    saveUrl(url, name) {
      clickLink(url, name)
    }
  }
}
