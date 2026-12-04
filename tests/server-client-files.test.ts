import { describe, expect, it } from 'vitest'
import {
  base64Bytes,
  FILES_PER_INVOKE,
  OPEN_CHANNELS,
  pathFileName,
  SAVE_CHANNELS,
  type FileIo
} from '../src/renderer/src/server-client/file-channels'
import { createServerApi } from '../src/renderer/src/server-client/server-api'

// The web client's file channels: pick → upload → invoke with the upload ids, save channels that
// fetch their downloads, and images saved straight from /media or base64. fetch, the file picker
// and downloads are fakes.

type Call = { url: string; init?: RequestInit }

class QuietEventSource {
  readyState = 0
  addEventListener(): void {
    // events are not used by these tests
  }
  close(): void {
    // nothing to release
  }
}

function fakeIo(picks: File[][] = []): FileIo & {
  pickCalls: { accept: string; multiple: boolean }[]
  blobs: { blob: Blob; name: string }[]
  urls: { url: string; name: string }[]
} {
  const pickCalls: { accept: string; multiple: boolean }[] = []
  const blobs: { blob: Blob; name: string }[] = []
  const urls: { url: string; name: string }[] = []
  return {
    pickCalls,
    blobs,
    urls,
    pickFiles(options) {
      pickCalls.push(options)
      return Promise.resolve(picks.shift() ?? [])
    },
    saveBlob(blob, name) {
      blobs.push({ blob, name })
    },
    saveUrl(url, name) {
      urls.push({ url, name })
    }
  }
}

type Responder = (url: string, init?: RequestInit) => Response | Promise<Response>

function setup(
  respond: Responder,
  picks: File[][] = []
): {
  api: ReturnType<typeof createServerApi>
  io: ReturnType<typeof fakeIo>
  calls: Call[]
} {
  const calls: Call[] = []
  const io = fakeIo(picks)
  const api = createServerApi({
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return respond(url, init)
    }) as unknown as typeof fetch,
    createEventSource: () => new QuietEventSource(),
    clientId: 'client-1',
    now: () => 1234,
    files: io
  })
  return { api, io, calls }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const header = (call: Call, name: string): string | undefined =>
  (call.init?.headers as Record<string, string> | undefined)?.[name]

const invokes = (calls: Call[]): Call[] =>
  calls.filter((call) => call.url.startsWith('/api/invoke/'))
const uploads = (calls: Call[]): Call[] =>
  calls.filter((call) => call.url.startsWith('/api/upload'))

/** A server that numbers uploads and answers invokes with `answer`. */
function server(answer: (channel: string, call: Call) => unknown): Responder {
  let next = 0
  return (url, init) => {
    if (url.startsWith('/api/upload')) {
      next++
      return json({ id: next.toString(16).padStart(32, '0'), name: 'x', size: 1 })
    }
    const channel = decodeURIComponent(url.replace('/api/invoke/', ''))
    return json(answer(channel, { url, init }))
  }
}

describe('server client files: open channels', () => {
  it('opens the picker before anything is awaited', () => {
    const { api, io } = setup(server(() => ({ result: { count: 0 } })))
    void api.invoke('library:import', { stackId: null })
    // Synchronously, inside the click that called invoke()
    expect(io.pickCalls).toEqual([
      { accept: OPEN_CHANNELS['library:import'].accept, multiple: true }
    ])
  })

  it('uploads the picked files and invokes with their ids, returning the server answer', async () => {
    const a = new File(['one'], '첫째.txt')
    const b = new File(['two'], 'b.zip')
    const { api, calls } = setup(
      server((channel) => ({ result: { count: 2, channel } })),
      [[a, b]]
    )
    const result = await api.invoke('frags:importTxt', undefined)
    expect(result).toEqual({ count: 2, channel: 'frags:importTxt' })
    const ups = uploads(calls)
    expect(ups.map((call) => call.url)).toEqual([
      `/api/upload?name=${encodeURIComponent('첫째.txt')}`,
      '/api/upload?name=b.zip'
    ])
    expect(ups[0].init?.method).toBe('POST')
    expect(header(ups[0], 'content-type')).toBe('application/octet-stream')
    expect(header(ups[0], 'x-nais-client')).toBe('client-1')
    expect(ups[0].init?.body).toBe(a)
    const [call] = invokes(calls)
    expect(call.url).toBe('/api/invoke/frags%3AimportTxt')
    expect(header(call, 'x-nais-files')).toBe(`${'1'.padStart(32, '0')},${'2'.padStart(32, '0')}`)
    expect(header(call, 'x-nais-client')).toBe('client-1')
    expect(header(call, 'content-type')).toBe('application/json')
  })

  it('answers each channel’s own cancel without calling the server', async () => {
    const expected: Record<keyof typeof OPEN_CHANNELS, unknown> = {
      'chars:pickThumbnail': { thumbnail: null },
      'frags:importTxt': { count: 0 },
      'backup:import': { canceled: true },
      'library:import': { count: 0 },
      'vibes:add': { count: 0 },
      'crefs:add': { count: 0 },
      'scenes:importJson': { count: 0, canceled: true }
    }
    const requests: Record<keyof typeof OPEN_CHANNELS, unknown> = {
      'chars:pickThumbnail': { id: 1 },
      'frags:importTxt': undefined,
      'backup:import': undefined,
      'library:import': { stackId: null },
      'vibes:add': { folderId: null },
      'crefs:add': { folderId: null },
      'scenes:importJson': { presetId: 1 }
    }
    for (const channel of Object.keys(expected) as (keyof typeof OPEN_CHANNELS)[]) {
      const { api, calls } = setup(server(() => ({ error: 'must not be called' })))
      expect(await api.invoke(channel, requests[channel] as never)).toEqual(expected[channel])
      expect(calls).toEqual([])
    }
  })

  it('matches the desktop dialogs: single picks send one file, filters become accept', async () => {
    expect(OPEN_CHANNELS['backup:import']).toMatchObject({ multiple: false })
    expect(OPEN_CHANNELS['backup:import'].accept.split(',')).toEqual(
      expect.arrayContaining(['.nais', '.json'])
    )
    expect(OPEN_CHANNELS['chars:pickThumbnail'].accept).toContain('.gif')
    expect(OPEN_CHANNELS['vibes:add'].accept).not.toContain('.gif')
    const { api, calls } = setup(
      server(() => ({ result: { thumbnail: 'data:image/webp;base64,AA' } })),
      [[new File(['a'], 'a.png'), new File(['b'], 'b.png')]]
    )
    expect(await api.invoke('chars:pickThumbnail', { id: 3 })).toEqual({
      thumbnail: 'data:image/webp;base64,AA'
    })
    expect(uploads(calls)).toHaveLength(1)
    expect(JSON.parse(String(invokes(calls)[0].init?.body))).toEqual({ id: 3 })
  })

  it('splits large picks into several invokes and adds up their counts', async () => {
    const files = Array.from(
      { length: FILES_PER_INVOKE + 5 },
      (_, i) => new File(['x'], `${i}.png`)
    )
    const { api, calls } = setup(
      server((_channel, call) => ({
        result: { count: String(header(call, 'x-nais-files')).split(',').length }
      })),
      [files]
    )
    expect(await api.invoke('vibes:add', { folderId: 7 })).toEqual({ count: FILES_PER_INVOKE + 5 })
    expect(invokes(calls)).toHaveLength(2)
    expect(String(header(invokes(calls)[1], 'x-nais-files')).split(',')).toHaveLength(5)
  })

  it('fails with the server message when an upload is refused', async () => {
    const { api, calls } = setup(
      (url) =>
        url.startsWith('/api/upload')
          ? json({ error: 'File is larger than 10 bytes' }, 413)
          : json({ result: { canceled: true } }),
      [[new File(['big'], 'big.nais')]]
    )
    await expect(api.invoke('backup:import', undefined)).rejects.toThrow(
      /big\.nais.*larger than 10/
    )
    expect(invokes(calls)).toEqual([])
  })
})

describe('server client files: save channels', () => {
  it('asks for downloads and fetches each listed one', async () => {
    const token = 'ab'.repeat(16)
    const { api, io, calls } = setup(
      server(() => ({
        result: { saved: true },
        downloads: [
          { token, name: 'NAIS3-backup.nais', size: 10 },
          { token: '../../etc', name: 'bad', size: 1 }
        ]
      }))
    )
    expect(await api.invoke('backup:export', undefined)).toEqual({ saved: true })
    expect(header(invokes(calls)[0], 'x-nais-download')).toBe('1')
    expect(io.urls).toEqual([{ url: `/api/download/${token}`, name: 'NAIS3-backup.nais' }])
  })

  it('covers every save dialog of the desktop, and nothing is downloaded on a cancel', async () => {
    expect([...SAVE_CHANNELS].sort()).toEqual(
      [
        'backup:export',
        'backup:exportLegacy',
        'frags:exportAll',
        'frags:exportTxt',
        'library:export',
        'library:exportStack',
        'scenes:bulkExportZip',
        'scenes:exportJson',
        'scenes:exportZip'
      ].sort()
    )
    const { api, io } = setup(server(() => ({ result: { count: 0 } })))
    expect(await api.invoke('library:export', { ids: [] })).toEqual({ count: 0 })
    expect(io.urls).toEqual([])
  })

  it('leaves the folder pick for the save location to the server (a cancel)', async () => {
    const { api, io, calls } = setup(server(() => ({ result: { dir: null } })))
    expect(await api.invoke('settings:pickSaveDir', { target: 'main' })).toEqual({ dir: null })
    expect(io.pickCalls).toEqual([])
    expect(header(invokes(calls)[0], 'x-nais-download')).toBeUndefined()
  })
})

describe('server client files: images', () => {
  it('saves an image from /media under its file name', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const { api, io, calls } = setup((url) =>
      url.startsWith('/media')
        ? new Response(png, { headers: { 'content-type': 'image/png' } })
        : json({ error: 'no' }, 500)
    )
    const path = '/data/pictures/NAIS3/2026-12-05/img 01.png'
    expect(await api.invoke('images:saveAs', { filePath: path })).toEqual({ saved: true })
    expect(calls.map((call) => call.url)).toEqual([`/media?path=${encodeURIComponent(path)}`])
    expect(io.blobs.map((entry) => entry.name)).toEqual(['img 01.png'])
    expect(new Uint8Array(await io.blobs[0].blob.arrayBuffer())).toEqual(png)
  })

  it('reports nothing saved for refused or expired images', async () => {
    const forbidden = setup(() => new Response('forbidden', { status: 403 }))
    expect(await forbidden.api.invoke('images:saveAs', { filePath: '/etc/passwd' })).toEqual({
      saved: false
    })
    // An expired in-memory image answers with its webp thumbnail, which the desktop would not save
    const expired = setup(
      () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/webp' } })
    )
    expect(await expired.api.invoke('images:saveAs', { filePath: 'memory://abc' })).toEqual({
      saved: false
    })
    expect([...forbidden.io.blobs, ...expired.io.blobs]).toEqual([])
    const live = setup(
      () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
    )
    expect(await live.api.invoke('images:saveAs', { filePath: 'memory://abc' })).toEqual({
      saved: true
    })
    expect(live.io.blobs.map((entry) => entry.name)).toEqual(['NAIS3_1234.png'])
  })

  it('saves base64 images without the server', async () => {
    const { api, io, calls } = setup(() => json({ error: 'no' }, 500))
    expect(
      await api.invoke('images:saveBase64As', {
        base64: 'data:image/png;base64,iVBORw==',
        defaultName: 'mosaic.png'
      })
    ).toEqual({ saved: true })
    expect(await api.invoke('images:saveBase64As', { base64: 'AAEC' })).toEqual({ saved: true })
    expect(calls).toEqual([])
    expect(io.blobs.map((entry) => [entry.name, entry.blob.type])).toEqual([
      ['mosaic.png', 'image/png'],
      ['NAIS3_1234.png', 'image/png']
    ])
    expect(new Uint8Array(await io.blobs[0].blob.arrayBuffer())).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    )
    expect([...base64Bytes('AAEC')]).toEqual([0, 1, 2])
    expect(pathFileName('C:\\a\\b.png')).toBe('b.png')
  })
})

describe('server client files: without a file picker', () => {
  it('sends file channels to the server as plain invokes', async () => {
    const calls: Call[] = []
    const api = createServerApi({
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({ url, init })
        return json({ result: { count: 0 } })
      }) as unknown as typeof fetch,
      createEventSource: () => new QuietEventSource()
    })
    expect(await api.invoke('library:import', { stackId: null })).toEqual({ count: 0 })
    expect(header(calls[0], 'x-nais-files')).toBeUndefined()
  })
})
