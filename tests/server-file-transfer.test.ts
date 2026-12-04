import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import JSZip from 'jszip'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

// Uploads, downloads and the per-request file dialogs of the HTTP transport, on a real port with
// fake handlers that use the shim's dialog exactly as the main process does.

type Hub = typeof import('../src/server/electron-shim/hub')
type Shim = typeof import('../src/server/electron-shim')
type NaisHttpServer = import('../src/server/http/server').NaisHttpServer

const workDir = mkdtempSync(join(tmpdir(), 'nais3-files-test-'))

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

let open: NaisHttpServer[] = []
afterEach(async () => {
  await Promise.all(open.map((server) => server.close()))
  open = []
})

let serial = 0

async function start(uploadLimit?: number): Promise<{
  hub: Hub
  shim: Shim
  base: string
  port: number
  tempDir: string
  server: NaisHttpServer
}> {
  vi.resetModules()
  const hub: Hub = await import('../src/server/electron-shim/hub')
  const shim: Shim = await import('../src/server/electron-shim')
  const http = await import('../src/server/http/server')
  const tempDir = join(workDir, `tmp-${++serial}`)
  const server = http.createNaisHttpServer({
    staticDir: null,
    allowedHosts: null,
    tempDir,
    uploadLimit
  })
  open.push(server)
  const address = await server.listen(0, '127.0.0.1')
  return {
    hub,
    shim,
    server,
    tempDir,
    port: address.port,
    base: `http://127.0.0.1:${address.port}`
  }
}

async function upload(
  base: string,
  name: string,
  content: string | Buffer,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(`${base}/api/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...headers },
    body: typeof content === 'string' ? content : new Uint8Array(content)
  })
}

async function uploadId(
  base: string,
  name: string,
  content: string,
  client = 'c1'
): Promise<string> {
  const response = await upload(base, name, content, { 'x-nais-client': client })
  expect(response.status).toBe(200)
  return ((await response.json()) as { id: string }).id
}

function invoke(
  base: string,
  channel: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(`${base}/api/invoke/${channel}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nais-client': 'c1', ...headers },
    body: body === undefined ? '' : JSON.stringify(body)
  })
}

/** Every file below `dir`, relative, with forward slashes. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replace(/\\/g, '/'))
    .sort()
}

/** node:http request so a body can be streamed without a declared length. */
function chunked(
  port: number,
  path: string,
  chunks: Buffer[]
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' }
      },
      (res) => {
        const parts: Buffer[] = []
        res.on('data', (chunk: Buffer) => parts.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf-8') })
        )
      }
    )
    req.on('error', reject)
    for (const chunk of chunks) req.write(chunk)
    req.end()
  })
}

/** A handler shaped like the main process's open dialogs: reads every picked file. */
function registerOpen(
  hub: Hub,
  shim: Shim,
  channel: string,
  properties: string[],
  extensions: string[]
): void {
  hub.registerHandler(channel, async () => {
    const result = await shim.dialog.showOpenDialog(
      {} as never,
      {
        properties,
        filters: [{ name: 'files', extensions }]
      } as never
    )
    if (result.canceled) return { canceled: true }
    return {
      files: result.filePaths.map((path) => ({
        name: basename(path),
        text: readFileSync(path, 'utf-8')
      }))
    }
  })
}

describe('server files: upload', () => {
  it('stores the file under the temp folder with its original name and answers an id', async () => {
    const { base, tempDir } = await start()
    const response = await upload(base, '조각 목록.txt', 'hello')
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
    const body = (await response.json()) as { id: string; name: string; size: number }
    expect(body).toMatchObject({ name: '조각 목록.txt', size: 5 })
    expect(body.id).toMatch(/^[0-9a-f]{32}$/)
    expect(filesUnder(join(tempDir, 'web-files'))).toEqual([`uploads/${body.id}/조각 목록.txt`])
  })

  it('keeps names inside the upload folder whatever they contain', async () => {
    const { base, tempDir } = await start()
    for (const name of [
      '../../escape.txt',
      '..\\..\\escape2.txt',
      '/etc/passwd',
      '..',
      'a:b*c?.txt',
      'CON.txt'
    ]) {
      const response = await upload(base, name, 'x')
      expect(response.status).toBe(200)
    }
    expect(existsSync(join(tempDir, 'escape.txt'))).toBe(false)
    expect(existsSync(join(workDir, 'escape.txt'))).toBe(false)
    const names = filesUnder(join(tempDir, 'web-files')).map((path) => {
      const parts = path.split('/')
      expect(parts.slice(0, 1)).toEqual(['uploads'])
      expect(parts).toHaveLength(3)
      return parts[2]
    })
    expect(names.sort()).toEqual(
      ['_CON.txt', 'a_b_c_.txt', 'escape.txt', 'escape2.txt', 'file', 'passwd'].sort()
    )
  })

  it('refuses oversized files, with and without a declared length, leaving nothing behind', async () => {
    const { base, port, tempDir } = await start(10)
    const declared = await upload(base, 'big.bin', Buffer.alloc(11))
    expect(declared.status).toBe(413)
    const streamed = await chunked(port, '/api/upload?name=big.bin', [
      Buffer.alloc(6),
      Buffer.alloc(6)
    ])
    expect(streamed.status).toBe(413)
    expect(filesUnder(join(tempDir, 'web-files'))).toEqual([])
    const fits = await upload(base, 'ok.bin', Buffer.alloc(10))
    expect(fits.status).toBe(200)
  })

  it('accepts only same-origin octet-stream POSTs', async () => {
    const { base } = await start()
    const form = await fetch(`${base}/api/upload?name=a.txt`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'x'
    })
    expect(form.status).toBe(415)
    const crossSite = await upload(base, 'a.txt', 'x', { origin: 'https://evil.example' })
    expect(crossSite.status).toBe(403)
    const get = await fetch(`${base}/api/upload`)
    expect(get.status).toBe(405)
  })
})

describe('server files: open dialogs', () => {
  it('answers the open dialog with the uploads named in the request, once', async () => {
    const { base, hub, shim, tempDir } = await start()
    registerOpen(hub, shim, 'test:open', ['openFile', 'multiSelections'], ['txt', 'zip'])
    const a = await uploadId(base, 'first.txt', 'one')
    const b = await uploadId(base, 'second.TXT', 'two')
    const response = await invoke(base, 'test:open', undefined, { 'x-nais-files': `${a},${b}` })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      result: {
        files: [
          { name: 'first.txt', text: 'one' },
          { name: 'second.TXT', text: 'two' }
        ]
      }
    })
    // Used up: the files are gone and the ids cannot be named again
    expect(filesUnder(join(tempDir, 'web-files'))).toEqual([])
    const again = await invoke(base, 'test:open', undefined, { 'x-nais-files': a })
    expect(again.status).toBe(400)
  })

  it('answers a cancel without the header, and filters like the desktop dialog', async () => {
    const { base, hub, shim } = await start()
    registerOpen(hub, shim, 'test:single', ['openFile'], ['json'])
    expect(await (await invoke(base, 'test:single', undefined)).json()).toEqual({
      result: { canceled: true }
    })
    const png = await uploadId(base, 'picture.png', 'png')
    const first = await uploadId(base, 'a.json', '{"a":1}')
    const second = await uploadId(base, 'b.json', '{"b":2}')
    const picked = await invoke(base, 'test:single', undefined, {
      'x-nais-files': `${png},${first},${second}`
    })
    // Not a multi-selection: the first matching file only
    expect(await picked.json()).toEqual({
      result: { files: [{ name: 'a.json', text: '{"a":1}' }] }
    })
    const onlyWrongType = await uploadId(base, 'other.png', 'png')
    const wrong = await invoke(base, 'test:single', undefined, { 'x-nais-files': onlyWrongType })
    expect(await wrong.json()).toEqual({ result: { canceled: true } })
  })

  it('rejects unknown, malformed, duplicated and other clients’ upload ids', async () => {
    const { base, hub, shim } = await start()
    registerOpen(hub, shim, 'test:open', ['openFile', 'multiSelections'], ['txt'])
    const unknown = await invoke(base, 'test:open', undefined, { 'x-nais-files': 'f'.repeat(32) })
    expect(unknown.status).toBe(400)
    const malformed = await invoke(base, 'test:open', undefined, { 'x-nais-files': '../uploads' })
    expect(malformed.status).toBe(400)
    const id = await uploadId(base, 'a.txt', 'a', 'client-a')
    const dup = await invoke(base, 'test:open', undefined, { 'x-nais-files': `${id},${id}` })
    expect(dup.status).toBe(400)
    const other = await invoke(base, 'test:open', undefined, {
      'x-nais-files': id,
      'x-nais-client': 'client-b'
    })
    expect(other.status).toBe(400)
    // A failed attempt does not use the upload up
    const own = await invoke(base, 'test:open', undefined, {
      'x-nais-files': id,
      'x-nais-client': 'client-a'
    })
    expect(await own.json()).toEqual({ result: { files: [{ name: 'a.txt', text: 'a' }] } })
  })

  it('keeps two requests in flight apart', async () => {
    const { base, hub, shim } = await start()
    const gates: (() => void)[] = []
    hub.registerHandler('test:slow', async (_event, req) => {
      // Both requests reach this point before either opens its dialog
      await new Promise<void>((resolve) => gates.push(resolve))
      const result = await shim.dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections']
      } as never)
      const save = await shim.dialog.showSaveDialog({ defaultPath: `${String(req)}.txt` } as never)
      writeFileSync(save.filePath, `saved by ${String(req)}`)
      return result.filePaths.map((path) => readFileSync(path, 'utf-8'))
    })
    const a = await uploadId(base, 'a.txt', 'file of A')
    const b1 = await uploadId(base, 'b1.txt', 'first of B')
    const b2 = await uploadId(base, 'b2.txt', 'second of B')
    const first = invoke(base, 'test:slow', 'A', { 'x-nais-files': a, 'x-nais-download': '1' })
    const second = invoke(base, 'test:slow', 'B', {
      'x-nais-files': `${b1},${b2}`,
      'x-nais-download': '1'
    })
    for (let i = 0; i < 200 && gates.length < 2; i++) await new Promise((r) => setTimeout(r, 5))
    expect(gates).toHaveLength(2)
    gates[1]()
    gates[0]()
    const answers = (await Promise.all([first, second].map(async (p) => (await p).json()))) as {
      result: string[]
      downloads: { token: string; name: string }[]
    }[]
    expect(answers[0].result).toEqual(['file of A'])
    expect(answers[1].result).toEqual(['first of B', 'second of B'])
    expect(answers[0].downloads.map((d) => d.name)).toEqual(['A.txt'])
    expect(answers[1].downloads.map((d) => d.name)).toEqual(['B.txt'])
    const textA = await (
      await fetch(`${base}/api/download/${answers[0].downloads[0].token}`)
    ).text()
    const textB = await (
      await fetch(`${base}/api/download/${answers[1].downloads[0].token}`)
    ).text()
    expect([textA, textB]).toEqual(['saved by A', 'saved by B'])
  })

  it('deletes the uploads and the request folder when the handler fails', async () => {
    const { base, hub, shim, tempDir } = await start()
    hub.registerHandler('test:fails', async () => {
      const opened = await shim.dialog.showOpenDialog({ properties: ['openFile'] } as never)
      const saved = await shim.dialog.showSaveDialog({ defaultPath: 'x.txt' } as never)
      writeFileSync(saved.filePath, 'partial')
      throw new Error(`could not read ${basename(opened.filePaths[0])}`)
    })
    const id = await uploadId(base, 'broken.txt', '?')
    const response = await invoke(base, 'test:fails', undefined, {
      'x-nais-files': id,
      'x-nais-download': '1'
    })
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'could not read broken.txt' })
    expect(filesUnder(join(tempDir, 'web-files'))).toEqual([])
  })
})

describe('server files: save dialogs and downloads', () => {
  it('turns a saved file into a one-time download with the original name', async () => {
    const { base, hub, shim, tempDir } = await start()
    hub.registerHandler('test:save', async () => {
      const result = await shim.dialog.showSaveDialog(
        {} as never,
        {
          defaultPath: 'C:\\Users\\someone\\Pictures\\백업 2026-12-05.nais',
          filters: [{ name: 'NAIS', extensions: ['nais'] }]
        } as never
      )
      if (result.canceled) return { saved: false }
      // The path is inside the request's own folder under the temp folder
      expect(relative(tempDir, result.filePath).startsWith('..')).toBe(false)
      writeFileSync(result.filePath, 'archive bytes')
      return { saved: true }
    })

    // Without the header the dialog is cancelled, exactly as before
    expect(await (await invoke(base, 'test:save', undefined)).json()).toEqual({
      result: { saved: false }
    })

    const response = await invoke(base, 'test:save', undefined, { 'x-nais-download': '1' })
    const body = (await response.json()) as {
      result: unknown
      downloads: { token: string; name: string; size: number }[]
    }
    expect(body.result).toEqual({ saved: true })
    expect(body.downloads).toHaveLength(1)
    const [download] = body.downloads
    expect(download).toMatchObject({ name: '백업 2026-12-05.nais', size: 13 })
    expect(filesUnder(join(tempDir, 'web-files'))).toEqual([
      `downloads/${download.token}/백업 2026-12-05.nais`
    ])

    const file = await fetch(`${base}/api/download/${download.token}`)
    expect(file.status).toBe(200)
    expect(file.headers.get('content-disposition')).toBe(
      `attachment; filename="__ 2026-12-05.nais"; filename*=UTF-8''${encodeURIComponent('백업 2026-12-05.nais')}`
    )
    expect(file.headers.get('content-length')).toBe('13')
    expect(file.headers.get('cache-control')).toBe('no-store')
    expect(file.headers.get('access-control-allow-origin')).toBeNull()
    expect(await file.text()).toBe('archive bytes')
    for (let i = 0; i < 100 && filesUnder(join(tempDir, 'web-files')).length > 0; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(filesUnder(join(tempDir, 'web-files'))).toEqual([])

    const again = await fetch(`${base}/api/download/${download.token}`)
    expect(again.status).toBe(404)
  })

  it('adds the filter extension to a suggested name without one and lists nothing unsaved', async () => {
    const { base, hub, shim } = await start()
    hub.registerHandler('test:noext', async () => {
      const result = await shim.dialog.showSaveDialog({
        defaultPath: 'scenes',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      } as never)
      writeFileSync(result.filePath, '{}')
      return basename(result.filePath)
    })
    // A handler that asks for a path but writes nothing (an export of zero rows) gives no download
    hub.registerHandler('test:nowrite', async () => {
      await shim.dialog.showSaveDialog({ defaultPath: 'empty.zip' } as never)
      return 0
    })
    const named = (await (
      await invoke(base, 'test:noext', undefined, { 'x-nais-download': '1' })
    ).json()) as {
      result: string
      downloads: { name: string }[]
    }
    expect(named.result).toBe('scenes.json')
    expect(named.downloads.map((d) => d.name)).toEqual(['scenes.json'])
    expect(
      await (await invoke(base, 'test:nowrite', undefined, { 'x-nais-download': '1' })).json()
    ).toEqual({
      result: 0
    })
  })

  it('refuses download tokens that are unknown, malformed or not a GET', async () => {
    const { base } = await start()
    for (const token of ['f'.repeat(32), '..%2F..%2Fsecret', '../uploads', '']) {
      const response = await fetch(`${base}/api/download/${token}`)
      expect(response.status).toBe(404)
    }
    expect((await fetch(`${base}/api/download/${'a'.repeat(32)}`, { method: 'HEAD' })).status).toBe(
      405
    )
    const crossSite = await fetch(`${base}/api/download/${'a'.repeat(32)}`, {
      headers: { origin: 'https://evil.example' }
    })
    expect(crossSite.status).toBe(403)
  })

  it('zips the library export folder into one download', async () => {
    const { base, hub, shim, tempDir } = await start()
    const exportTo = async (prefix: string): Promise<number> => {
      const result = await shim.dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory']
      } as never)
      if (result.canceled) return 0
      const dir = result.filePaths[0]
      writeFileSync(join(dir, `${prefix}_001.png`), 'first')
      writeFileSync(join(dir, `${prefix}_002.webp`), 'second')
      return 2
    }
    hub.registerHandler('library:exportStack', () => exportTo('장면'))
    hub.registerHandler('settings:pickSaveDir', async () => {
      const result = await shim.dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory']
      } as never)
      return { dir: result.canceled ? null : result.filePaths[0] }
    })

    expect(await (await invoke(base, 'library:exportStack', { id: 1 })).json()).toEqual({
      result: 0
    })
    const response = await invoke(
      base,
      'library:exportStack',
      { id: 1 },
      { 'x-nais-download': '1' }
    )
    const body = (await response.json()) as {
      result: number
      downloads: { token: string; name: string }[]
    }
    expect(body.result).toBe(2)
    expect(body.downloads.map((d) => d.name)).toEqual(['장면.zip'])
    const zipResponse = await fetch(`${base}/api/download/${body.downloads[0].token}`)
    expect(zipResponse.headers.get('content-type')).toBe('application/zip')
    const zip = await JSZip.loadAsync(await zipResponse.arrayBuffer())
    expect(Object.keys(zip.files).sort()).toEqual(['장면_001.png', '장면_002.webp'])
    expect(await zip.file('장면_002.webp')!.async('string')).toBe('second')

    // A folder pick anywhere else (the image save location) stays cancelled, header or not
    expect(
      await (
        await invoke(base, 'settings:pickSaveDir', { target: 'main' }, { 'x-nais-download': '1' })
      ).json()
    ).toEqual({ result: { dir: null } })
    for (let i = 0; i < 100 && filesUnder(join(tempDir, 'web-files')).length > 0; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(filesUnder(join(tempDir, 'web-files'))).toEqual([])
  })
})

describe('server files: expiry and start-up', () => {
  it('deletes unused uploads and unfetched downloads after the time limit', async () => {
    vi.resetModules()
    const { FileTransfer } = await import('../src/server/http/file-transfer')
    const { runInDialogScope } = await import('../src/server/electron-shim/dialog')
    const { showSaveDialog } = await import('../src/server/electron-shim/dialog')
    let clock = 1_000
    const tempDir = join(workDir, 'expiry')
    const transfer = new FileTransfer(tempDir, { ttlMs: 100, now: () => clock })
    try {
      // An upload, placed the way handleUpload places it, through a fake request/response pair
      const uploadRoot = join(transfer.root, 'uploads')
      const fakeReq = Object.assign(
        (await import('node:stream')).Readable.from([Buffer.from('payload')]),
        { headers: { 'content-type': 'application/octet-stream' }, complete: true }
      )
      let status = 0
      const fakeRes = {
        headersSent: false,
        destroyed: false,
        setHeader: () => undefined,
        writeHead(code: number) {
          status = code
          return this
        },
        end: () => undefined
      }
      await transfer.handleUpload(fakeReq as never, fakeRes as never, '?name=a.txt')
      expect(status).toBe(200)
      expect(transfer.pendingUploads).toBe(1)
      expect(readdirSync(uploadRoot)).toHaveLength(1)

      const session = transfer.openSession(
        { headers: { 'x-nais-download': '1' } } as never,
        'test:save'
      )!
      await runInDialogScope(session.scope, async () => {
        const { filePath } = await showSaveDialog({ defaultPath: 'out.txt' })
        writeFileSync(filePath, 'out')
      })
      const downloads = await session.finish()
      expect(downloads).toHaveLength(1)
      expect(transfer.pendingDownloads).toBe(1)

      clock += 99
      transfer.sweep()
      expect(transfer.pendingUploads).toBe(1)
      expect(transfer.pendingDownloads).toBe(1)
      clock += 2
      transfer.sweep()
      expect(transfer.pendingUploads).toBe(0)
      expect(transfer.pendingDownloads).toBe(0)
      expect(filesUnder(transfer.root)).toEqual([])
    } finally {
      transfer.close()
    }
  })

  it('empties its own folder at start and leaves the rest of the temp folder alone', async () => {
    vi.resetModules()
    const { FileTransfer } = await import('../src/server/http/file-transfer')
    const tempDir = join(workDir, 'restart')
    mkdirSync(join(tempDir, 'web-files', 'uploads', 'a'.repeat(32)), { recursive: true })
    writeFileSync(join(tempDir, 'web-files', 'uploads', 'a'.repeat(32), 'old.txt'), 'old')
    writeFileSync(join(tempDir, 'unrelated.txt'), 'keep')
    const transfer = new FileTransfer(tempDir)
    try {
      expect(filesUnder(transfer.root)).toEqual([])
      expect(readFileSync(join(tempDir, 'unrelated.txt'), 'utf-8')).toBe('keep')
      expect(dirname(transfer.root)).toBe(tempDir)
    } finally {
      transfer.close()
    }
  })
})
