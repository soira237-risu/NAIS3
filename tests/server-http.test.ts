import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { QueueDigest } from '../src/shared/queue-patch'
import type { QueueItemSummary } from '../src/shared/types'

// The HTTP transport on a real port (0 = any free one), with fake handlers and a fake image
// protocol registered in the shim's hub.

type Hub = typeof import('../src/server/electron-shim/hub')
type HttpModule = typeof import('../src/server/http/server')
type NaisHttpServer = import('../src/server/http/server').NaisHttpServer

const workDir = mkdtempSync(join(tmpdir(), 'nais3-http-test-'))
const staticDir = join(workDir, 'client')
const SECRET = 'top secret outside the client folder'
/** The queue digest the page computes for these items */
const digest = (items: QueueItemSummary[]): string => new QueueDigest().of(items)

beforeAll(() => {
  mkdirSync(join(staticDir, 'assets'), { recursive: true })
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>client</title>')
  writeFileSync(join(staticDir, 'assets', 'index-abc123.js'), 'console.log(1)')
  writeFileSync(join(staticDir, 'favicon.svg'), '<svg/>')
  writeFileSync(join(workDir, 'secret.txt'), SECRET)
})

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

let open: NaisHttpServer[] = []
afterEach(async () => {
  await Promise.all(open.map((server) => server.close()))
  open = []
})

async function start(
  options: Partial<import('../src/server/http/server').NaisHttpOptions> = {}
): Promise<{ hub: Hub; base: string; port: number; server: NaisHttpServer }> {
  vi.resetModules()
  const hub: Hub = await import('../src/server/electron-shim/hub')
  const http: HttpModule = await import('../src/server/http/server')
  const server = http.createNaisHttpServer({ staticDir, allowedHosts: null, ...options })
  open.push(server)
  const address = await server.listen(0, '127.0.0.1')
  return { hub, server, port: address.port, base: `http://127.0.0.1:${address.port}` }
}

type RawResponse = {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

/** node:http request, so Host/Origin and unnormalized paths go out exactly as written. */
async function raw(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer
): Promise<RawResponse> {
  const response = await rawBytes(port, method, path, headers, body)
  return { ...response, body: response.body.toString('utf-8') }
}

/** raw() with the body as bytes and no decoding, for compressed answers. */
function rawBytes(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer
): Promise<Omit<RawResponse, 'body'> & { body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
      )
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

function post(
  base: string,
  channel: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(`${base}/api/invoke/${channel}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? '' : JSON.stringify(body)
  })
}

type EventStream = {
  response: Response
  frames: { event: string; data: string }[]
  ended: Promise<void>
  waitFor(count: number): Promise<void>
  close(): void
}

/** Opens /api/events with a streaming fetch and collects its frames. */
async function openEvents(
  base: string,
  client?: string,
  headers: Record<string, string> = {}
): Promise<EventStream> {
  const controller = new AbortController()
  const response = await fetch(`${base}/api/events${client ? `?client=${client}` : ''}`, {
    headers,
    signal: controller.signal
  })
  const frames: { event: string; data: string }[] = []
  let text = ''
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        let end: number
        while ((end = text.indexOf('\n\n')) >= 0) {
          const block = text.slice(0, end)
          text = text.slice(end + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: ?(.*)$/m.exec(block)?.[1]
          if (event !== undefined && data !== undefined) frames.push({ event, data })
        }
      }
    } catch {
      // aborted
    }
  })()
  return {
    response,
    frames,
    ended: pump,
    async waitFor(count: number): Promise<void> {
      for (let i = 0; i < 100 && frames.length < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
    close(): void {
      controller.abort()
    }
  }
}

describe('server http: invoke', () => {
  it('round-trips values, null and undefined, passing the request as the handler argument', async () => {
    const { hub, base } = await start()
    hub.registerHandler('test:echo', (_event, req) => ({ got: req }))
    hub.registerHandler('test:nothing', () => undefined)
    hub.registerHandler('test:null', () => null)
    hub.registerHandler('test:args', (_event, ...args) => args.length)

    const echo = await post(base, 'test:echo', { a: [1, 'two', { three: true }] })
    expect(echo.status).toBe(200)
    expect(echo.headers.get('content-type')).toContain('application/json')
    expect(echo.headers.get('access-control-allow-origin')).toBeNull()
    expect(await echo.json()).toEqual({ result: { got: { a: [1, 'two', { three: true }] } } })

    const nothing = await post(base, 'test:nothing', undefined)
    expect(nothing.status).toBe(200)
    const nothingBody = (await nothing.json()) as Record<string, unknown>
    expect(nothingBody).toEqual({})
    expect('result' in nothingBody).toBe(false)

    expect(await (await post(base, 'test:null', undefined)).json()).toEqual({ result: null })
    // An empty body is "no argument", like invoke(channel) with an undefined request
    expect(await (await post(base, 'test:args', undefined)).json()).toEqual({ result: 0 })
    expect(await (await post(base, 'test:args', 5)).json()).toEqual({ result: 1 })
  })

  it('answers 500 with the message when the handler throws, 404 for unknown channels', async () => {
    const { hub, base } = await start()
    hub.registerHandler('test:throws', async () => {
      throw new Error('handler exploded')
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = await post(base, 'test:throws', {})
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: 'handler exploded' })
    consoleError.mockRestore()

    const unknown = await post(base, 'test:missing', {})
    expect(unknown.status).toBe(404)
    expect(((await unknown.json()) as { error: string }).error).toContain('test:missing')
  })

  it('rejects bad JSON, non-JSON content types and other methods', async () => {
    const { hub, base, port } = await start()
    hub.registerHandler('test:echo', (_event, req) => req)
    const bad = await fetch(`${base}/api/invoke/test:echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json'
    })
    expect(bad.status).toBe(400)
    // A form post (the cross-site "simple request") never reaches a handler
    const form = await raw(
      port,
      'POST',
      '/api/invoke/test:echo',
      { 'content-type': 'text/plain' },
      '{"a":1}'
    )
    expect(form.status).toBe(415)
    expect((await fetch(`${base}/api/invoke/test:echo`)).status).toBe(405)
  })

  it('limits the body size, with and without a declared length', async () => {
    const { hub, port } = await start({ bodyLimit: 1024 })
    const handler = vi.fn(() => 'ran')
    hub.registerHandler('test:big', handler)
    const big = JSON.stringify({ data: 'x'.repeat(4096) })
    const declared = await raw(
      port,
      'POST',
      '/api/invoke/test:big',
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(big))
      },
      big
    )
    expect(declared.status).toBe(413)

    const chunked = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/invoke/test:big',
          headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', reject)
      for (let i = 0; i < 8; i++) req.write(big.slice(i * 512, (i + 1) * 512))
      req.end(big.slice(4096))
    })
    expect(chunked).toBe(413)
    expect(handler).not.toHaveBeenCalled()

    const small = await raw(
      port,
      'POST',
      '/api/invoke/test:big',
      { 'content-type': 'application/json' },
      '{"a":1}'
    )
    expect(small.status).toBe(200)
  })
})

describe('server http: events', () => {
  it('streams broadcasts to every client and caller-only replies to the caller', async () => {
    const { hub, base, server } = await start()
    hub.registerHandler('test:progress', (event, req) => {
      event.sender.send('test:progress', { step: (req as { step: number }).step })
      return event.sender.isDestroyed()
    })

    const a = await openEvents(base, 'client-a')
    const b = await openEvents(base, 'client-b')
    expect(a.response.status).toBe(200)
    expect(a.response.headers.get('content-type')).toContain('text/event-stream')
    expect(a.response.headers.get('cache-control')).toContain('no-cache')
    expect(a.response.headers.get('x-accel-buffering')).toBe('no')
    await vi.waitFor(() => expect(server.events.size).toBe(2))

    hub.allClients.send('queue:changed', { items: [], running: false, delayMs: 0 })
    hub.emitBroadcast('test:empty', [])
    await a.waitFor(3)
    await b.waitFor(3)
    // Every stream starts with the server's boot id
    const hello = { event: 'nais:hello', data: JSON.stringify({ bootId: server.bootId }) }
    expect(a.frames).toEqual([
      hello,
      { event: 'queue:changed', data: '{"items":[],"running":false,"delayMs":0}' },
      { event: 'test:empty', data: '' }
    ])
    expect(b.frames).toEqual(a.frames)

    const reply = await post(base, 'test:progress', { step: 3 }, { 'x-nais-client': 'client-a' })
    expect(await reply.json()).toEqual({ result: false })
    await a.waitFor(4)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(a.frames.at(-1)).toEqual({ event: 'test:progress', data: '{"step":3}' })
    expect(b.frames).toHaveLength(3)

    // A caller without a stream: its sender reports destroyed and nothing is sent anywhere
    const orphan = await post(base, 'test:progress', { step: 4 }, { 'x-nais-client': 'client-z' })
    expect(await orphan.json()).toEqual({ result: true })

    a.close()
    await vi.waitFor(() => expect(server.events.size).toBe(1))
    expect(server.events.hasClient('client-a')).toBe(false)

    await server.close()
    await b.ended
    expect(server.events.size).toBe(0)
  })

  it('sends the queue as a snapshot and patches to streams that ask, the whole status to others', async () => {
    type QueueStatus = import('../src/shared/types').QueueStatus
    const item = (id: string, state = 'pending'): QueueStatus['items'][number] =>
      ({ id, state, request: {} }) as QueueStatus['items'][number]
    const first: QueueStatus = {
      items: [item('a'), item('c'), item('d')],
      running: false,
      delayMs: 600
    }
    let now = first
    const { hub, base, server } = await start({ queueStatus: () => now })
    const patched = await openEvents(base, 'p&queue=patch')
    const plain = await openEvents(base, 'q')
    await vi.waitFor(() => expect(server.events.size).toBe(2))
    const next: QueueStatus = {
      items: [item('a', 'generating'), item('c'), item('d'), item('b')],
      running: true,
      delayMs: 600
    }
    now = next
    hub.allClients.send('queue:changed', next)
    await patched.waitFor(3)
    await plain.waitFor(2)
    expect(patched.frames.slice(1).map(({ event, data }) => [event, JSON.parse(data)])).toEqual([
      ['queue:snapshot', { seq: 1, status: first, digest: digest(first.items) }],
      [
        'queue:patch',
        {
          seq: 2,
          running: true,
          delayMs: 600,
          items: [item('a', 'generating'), item('b')],
          digest: digest(next.items)
        }
      ]
    ])
    expect(plain.frames.slice(1)).toEqual([{ event: 'queue:changed', data: JSON.stringify(next) }])

    // A change the server did not broadcast reaches the open stream before a new one starts
    now = { ...next, items: next.items.slice(1) }
    const late = await openEvents(base, 'r&queue=patch')
    await late.waitFor(2)
    await patched.waitFor(4)
    expect(JSON.parse(patched.frames[3].data)).toEqual({
      seq: 3,
      running: true,
      delayMs: 600,
      removed: ['a'],
      digest: digest(now.items)
    })
    expect(JSON.parse(late.frames[1].data)).toEqual({
      seq: 3,
      status: now,
      digest: digest(now.items)
    })
    expect(plain.frames).toHaveLength(2)
    patched.close()
    plain.close()
    late.close()
  })

  it('starts a patch stream with the whole status when the queue was not known yet', async () => {
    const { hub, base, server } = await start()
    const patched = await openEvents(base, 'p&queue=patch')
    await vi.waitFor(() => expect(server.events.size).toBe(1))
    const first = {
      items: [{ id: 'a', state: 'pending', request: {} }],
      running: false,
      delayMs: 0
    }
    hub.allClients.send('queue:changed', first)
    hub.allClients.send('queue:changed', { ...first, running: true })
    await patched.waitFor(3)
    expect(patched.frames.slice(1).map(({ event, data }) => [event, JSON.parse(data)])).toEqual([
      [
        'queue:patch',
        {
          seq: 1,
          running: false,
          delayMs: 0,
          items: first.items,
          replace: true,
          digest: digest(first.items)
        }
      ],
      ['queue:patch', { seq: 2, running: true, delayMs: 0, digest: digest(first.items) }]
    ])
    patched.close()
  })

  it('tells the other pages what one of them changed, and only that', async () => {
    const { hub, base } = await start()
    for (const channel of ['settings:set', 'chars:update', 'chars:list', 'scenes:exportZip']) {
      hub.registerHandler(channel, () => undefined)
    }
    hub.registerHandler('frags:update', () => {
      throw new Error('refused')
    })
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const phone = await openEvents(base, 'phone')
    const pc = await openEvents(base, 'pc')
    const from = { 'x-nais-client': 'phone' }
    await post(base, 'settings:set', { key: 'main_params', value: '{}' }, from)
    await post(base, 'settings:set', { key: 'gen_delay_ms', value: '1' }, from)
    await post(base, 'chars:list', undefined, from)
    await post(base, 'scenes:exportZip', { presetId: 1 }, from)
    await post(base, 'frags:update', { id: 1, patch: {} }, from)
    await post(base, 'chars:update', { id: 1, patch: {} }, from)
    const changes = (stream: EventStream): string[] =>
      stream.frames.filter((f) => f.event === 'data:changed').map((f) => f.data)
    await vi.waitFor(() => expect(changes(pc)).toHaveLength(2))
    expect(changes(pc)).toEqual(['{"scope":"prompt"}', '{"scope":"chars"}'])
    expect(changes(phone)).toEqual([])
    quiet.mockRestore()
    phone.close()
    pc.close()
  })

  it('sends keep-alive comments', async () => {
    const { base } = await start({ keepAliveMs: 30 })
    const response = await fetch(`${base}/api/events?client=k`)
    const reader = response.body!.getReader()
    let text = ''
    while (!text.includes(': keep-alive')) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    expect(text).toContain('retry: 2000')
    expect(text).toContain(': keep-alive')
    await reader.cancel()
  })

  it('sends previews inline to streams that do not ask to pull them, as before', async () => {
    const { hub, base, port, server } = await start()
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
    const step = (stepIx: number, previewPng?: string): Record<string, unknown> => ({
      id: 'item-1',
      stepIx,
      totalSteps: 3,
      ...(previewPng === undefined ? {} : { previewPng })
    })
    // An old page (no parameter), one that asks for something else, and a new page
    const old = await openEvents(base, 'old')
    const other = await openEvents(base, 'other&previews=push')
    const puller = await openEvents(base, 'new&previews=pull')
    await vi.waitFor(() => expect(server.events.size).toBe(3))

    hub.emitBroadcast('generation:progress', [step(1, png.toString('base64'))])
    hub.emitBroadcast('generation:progress', [step(2)])
    hub.emitBroadcast('generation:progress', [step(3, Buffer.from('second').toString('base64'))])
    for (const stream of [old, other, puller]) await stream.waitFor(4)

    // Exactly the frames the server sent before previews could be pulled
    const inline = [
      step(1, png.toString('base64')),
      step(2),
      step(3, Buffer.from('second').toString('base64'))
    ].map((payload) => ({ event: 'generation:progress', data: JSON.stringify(payload) }))
    expect(old.frames.slice(1)).toEqual(inline)
    expect(other.frames.slice(1)).toEqual(inline)
    expect(puller.frames.slice(1).map((frame) => JSON.parse(frame.data))).toEqual([
      { id: 'item-1', stepIx: 1, totalSteps: 3, previewSeq: 1 },
      step(2),
      { id: 'item-1', stepIx: 3, totalSteps: 3, previewSeq: 2 }
    ])

    // The newest preview is there to pull, for as long as something generates
    const preview = await fetch(`${base}/api/preview`)
    expect(preview.status).toBe(200)
    expect(preview.headers.get('content-type')).toBe('image/png')
    expect(preview.headers.get('x-nais-preview-seq')).toBe('2')
    expect(preview.headers.get('x-nais-preview-id')).toBe('item-1')
    expect(Buffer.from(await preview.arrayBuffer()).toString()).toBe('second')
    hub.emitBroadcast('queue:changed', [{ items: [{ id: 'item-1', state: 'done' }] }])
    expect((await fetch(`${base}/api/preview`)).status).toBe(404)
    expect((await raw(port, 'GET', '/api/preview', { origin: 'http://evil.example' })).status).toBe(
      403
    )
    for (const stream of [old, other, puller]) stream.close()
  })
})

describe('server http: media', () => {
  it('passes the query to the nais-image protocol handler and streams its response', async () => {
    const { hub, base } = await start()
    const seen: string[] = []
    hub.registerProtocolHandler('nais-image', (request) => {
      seen.push(request.url)
      const url = new URL(request.url)
      if (url.searchParams.get('path') === 'outside')
        return new Response('forbidden', { status: 403 })
      if (url.searchParams.get('path') === 'expired') return new Response('gone', { status: 410 })
      if (url.searchParams.has('thumb')) {
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'content-type': 'image/webp', 'cache-control': 'max-age=31536000, immutable' }
        })
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('part1-'))
            controller.enqueue(new TextEncoder().encode('part2'))
            controller.close()
          }
        }),
        { headers: { 'content-type': 'image/png', 'accept-ranges': 'bytes' } }
      )
    })

    const query = '?path=C%3A%5Cimages%5Ca%20b.png'
    const file = await fetch(`${base}/media${query}`)
    expect(file.status).toBe(200)
    expect(file.headers.get('content-type')).toBe('image/png')
    // the original handler does not see Range, so the answer must not advertise it
    expect(file.headers.get('accept-ranges')).toBeNull()
    expect(await file.text()).toBe('part1-part2')
    expect(seen[0]).toBe(`nais-image://local/${query}`)

    const thumb = await fetch(`${base}/media?thumb=image&id=7&v=x`)
    expect(thumb.headers.get('cache-control')).toBe('max-age=31536000, immutable')
    expect([...new Uint8Array(await thumb.arrayBuffer())]).toEqual([1, 2, 3])

    expect((await fetch(`${base}/media?path=outside`)).status).toBe(403)
    expect((await fetch(`${base}/media?path=expired`)).status).toBe(410)
  })

  it('lets the browser keep original files and answers 304 while they are unchanged', async () => {
    const { hub, base, port } = await start()
    let reads = 0
    hub.registerProtocolHandler('nais-image', (request) => {
      const url = new URL(request.url)
      if (url.searchParams.has('thumb')) {
        return new Response(new Uint8Array([1]), {
          headers: {
            'content-type': 'image/webp',
            'cache-control': 'max-age=31536000, immutable',
            etag: '"thumb"'
          }
        })
      }
      if (url.searchParams.get('path') === 'memory') {
        // in-memory images (auto-save off) have no validator: nothing is promised about them
        return new Response(new Uint8Array([9]), { headers: { 'content-type': 'image/png' } })
      }
      reads++
      return new Response(new TextEncoder().encode('image-bytes'), {
        headers: {
          'content-type': 'image/png',
          etag: '"b-19a"',
          'last-modified': 'Thu, 01 Jan 2026 00:00:00 GMT',
          'content-length': '11'
        }
      })
    })

    const first = await raw(port, 'GET', '/media?path=a.png')
    expect(first.status).toBe(200)
    expect(first.body).toBe('image-bytes')
    expect(first.headers['etag']).toBe('"b-19a"')
    expect(first.headers['cache-control']).toBe('private, no-cache')

    const again = await raw(port, 'GET', '/media?path=a.png', { 'if-none-match': '"b-19a"' })
    expect(again.status).toBe(304)
    expect(again.body).toBe('')
    expect(again.headers['etag']).toBe('"b-19a"')
    expect(again.headers['cache-control']).toBe('private, no-cache')
    expect(again.headers['last-modified']).toBe('Thu, 01 Jan 2026 00:00:00 GMT')
    expect(again.headers['content-length']).toBeUndefined()

    const stale = await raw(port, 'GET', '/media?path=a.png', { 'if-none-match': '"old"' })
    expect(stale.status).toBe(200)
    expect(stale.body).toBe('image-bytes')
    expect(reads).toBe(3)

    // The thumbnail's own rule is kept; an answer without a validator gets no caching rule
    const thumb = await fetch(`${base}/media?thumb=image&id=1&v=x`)
    expect(thumb.headers.get('cache-control')).toBe('max-age=31536000, immutable')
    const memory = await raw(port, 'GET', '/media?path=memory')
    expect(memory.status).toBe(200)
    expect(memory.headers['cache-control']).toBeUndefined()
  })

  it('serves real files through net.fetch with a working revalidation round trip', async () => {
    const { hub, port } = await start()
    const net = await import('../src/server/electron-shim/net')
    const file = join(workDir, 'original.png')
    writeFileSync(file, Buffer.from('png-data'))
    hub.registerProtocolHandler('nais-image', () => net.net.fetch(pathToFileURL(file).toString()))
    const first = await raw(port, 'GET', '/media?path=original.png')
    expect(first.status).toBe(200)
    expect(first.body).toBe('png-data')
    const etag = String(first.headers['etag'])
    const again = await raw(port, 'GET', '/media?path=original.png', { 'if-none-match': etag })
    expect(again.status).toBe(304)
    writeFileSync(file, Buffer.from('png-data-changed'))
    const changed = await raw(port, 'GET', '/media?path=original.png', { 'if-none-match': etag })
    expect(changed.status).toBe(200)
    expect(changed.body).toBe('png-data-changed')
  })

  it('answers 503 before the protocol is registered and 500 when the handler throws', async () => {
    const { hub, base } = await start()
    expect((await fetch(`${base}/media?path=x`)).status).toBe(503)
    hub.registerProtocolHandler('nais-image', () => {
      throw new Error('boom')
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await fetch(`${base}/media?path=x`)).status).toBe(500)
    consoleError.mockRestore()
  })
})

describe('server http: compression', () => {
  it('sends the build’s compressed copy the client accepts, and the file itself otherwise', async () => {
    const dir = join(workDir, 'compressed-client')
    mkdirSync(join(dir, 'assets'), { recursive: true })
    const script = 'console.log("a fairly repetitive script");\n'.repeat(200)
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>c</title>')
    writeFileSync(join(dir, 'assets', 'app-1.js'), script)
    writeFileSync(join(dir, 'assets', 'pic.png'), Buffer.alloc(4096, 1))
    const { precompressDir } = await import('../src/server/http/compression')
    const summary = precompressDir(dir)
    // index.html is below the size worth compressing; the png is not a text format
    expect(summary.files).toBe(1)
    expect(existsSync(join(dir, 'assets', 'app-1.js.br'))).toBe(true)
    expect(existsSync(join(dir, 'assets', 'app-1.js.gz'))).toBe(true)
    expect(existsSync(join(dir, 'assets', 'pic.png.br'))).toBe(false)
    expect(existsSync(join(dir, 'index.html.br'))).toBe(false)
    expect(summary.brotliBytes).toBeLessThan(summary.originalBytes / 10)

    const { port } = await start({ staticDir: dir })
    const get = (path: string, accept?: string): ReturnType<typeof rawBytes> =>
      rawBytes(port, 'GET', path, accept === undefined ? {} : { 'accept-encoding': accept })

    const br = await get('/assets/app-1.js', 'gzip, deflate, br')
    expect(br.headers['content-encoding']).toBe('br')
    expect(br.headers['vary']).toBe('Accept-Encoding')
    expect(br.headers['content-type']).toContain('text/javascript')
    expect(br.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(Number(br.headers['content-length'])).toBe(br.body.length)
    expect(brotliDecompressSync(br.body).toString()).toBe(script)

    const gz = await get('/assets/app-1.js', 'gzip')
    expect(gz.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(gz.body).toString()).toBe(script)

    const refusedBr = await get('/assets/app-1.js', 'br;q=0, gzip;q=0.5')
    expect(refusedBr.headers['content-encoding']).toBe('gzip')

    for (const accept of [undefined, 'identity', 'br;q=0, gzip;q=0']) {
      const plain = await get('/assets/app-1.js', accept)
      expect(plain.headers['content-encoding'], accept).toBeUndefined()
      expect(plain.body.toString(), accept).toBe(script)
      expect(plain.headers['vary'], accept).toBe('Accept-Encoding')
    }

    const head = await rawBytes(port, 'HEAD', '/assets/app-1.js', { 'accept-encoding': 'br' })
    expect(head.headers['content-encoding']).toBe('br')
    expect(head.body.length).toBe(0)

    const png = await get('/assets/pic.png', 'br')
    expect(png.headers['content-encoding']).toBeUndefined()
    expect(png.headers['vary']).toBeUndefined()
    expect(png.body.length).toBe(4096)
  })

  it('compresses large invoke answers for clients that accept it', async () => {
    const { hub, port } = await start()
    const big = {
      rows: Array.from({ length: 300 }, (_, i) => ({ id: i, prompt: 'long hair, smile' }))
    }
    hub.registerHandler('test:big', () => big)
    hub.registerHandler('test:small', () => ({ ok: true }))
    const call = (channel: string, accept?: string): ReturnType<typeof rawBytes> =>
      rawBytes(
        port,
        'POST',
        `/api/invoke/${channel}`,
        {
          'content-type': 'application/json',
          ...(accept === undefined ? {} : { 'accept-encoding': accept })
        },
        ''
      )

    const br = await call('test:big', 'gzip, br')
    expect(br.status).toBe(200)
    expect(br.headers['content-encoding']).toBe('br')
    expect(br.headers['vary']).toBe('Accept-Encoding')
    expect(br.headers['cache-control']).toBe('no-store')
    expect(Number(br.headers['content-length'])).toBe(br.body.length)
    expect(JSON.parse(brotliDecompressSync(br.body).toString())).toEqual({ result: big })

    const gz = await call('test:big', 'gzip')
    expect(JSON.parse(gunzipSync(gz.body).toString())).toEqual({ result: big })

    const plain = await call('test:big')
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect(JSON.parse(plain.body.toString())).toEqual({ result: big })

    const small = await call('test:small', 'br')
    expect(small.headers['content-encoding']).toBeUndefined()
    expect(JSON.parse(small.body.toString())).toEqual({ result: { ok: true } })
  })

  it('reads Accept-Encoding weights', async () => {
    const { acceptedEncodings } = await import('../src/server/http/compression')
    expect(acceptedEncodings('gzip, deflate, br, zstd')).toEqual(['br', 'gzip'])
    expect(acceptedEncodings('gzip')).toEqual(['gzip'])
    expect(acceptedEncodings('BR;Q=0.1')).toEqual(['br'])
    expect(acceptedEncodings('*')).toEqual(['br', 'gzip'])
    expect(acceptedEncodings('*;q=0, gzip')).toEqual(['gzip'])
    expect(acceptedEncodings('br;q=0')).toEqual([])
    expect(acceptedEncodings('br;q=abc')).toEqual([])
    expect(acceptedEncodings(undefined)).toEqual([])
    expect(acceptedEncodings('')).toEqual([])
    expect(acceptedEncodings(['gzip', 'br'])).toEqual(['br', 'gzip'])
  })
})

describe('server http: card thumbnails as references', () => {
  const thumb = (seed: string): string => Buffer.from(seed.repeat(300)).toString('base64')
  type CardList = { folders: unknown[]; items: { id: number; name: string; thumbnail: string }[] }
  const list = (): CardList => ({
    folders: [],
    items: [
      { id: 1, name: 'a', thumbnail: thumb('a') },
      { id: 2, name: 'b', thumbnail: thumb('b') },
      { id: 3, name: 'none', thumbnail: '' }
    ]
  })

  it('answers a card list with references only when asked, and the thumbnails by hash', async () => {
    const { hub, base, port } = await start()
    hub.registerHandler('chars:list', list)
    hub.registerHandler('frags:list', list)

    const inline = await post(base, 'chars:list', undefined)
    expect(inline.headers.get('x-nais-thumb-refs')).toBeNull()
    expect(((await inline.json()) as { result: unknown }).result).toEqual(list())

    const referenced = await post(base, 'chars:list', undefined, { 'x-nais-thumb-refs': '1' })
    expect(referenced.headers.get('x-nais-thumb-refs')).toBe('1')
    const items = ((await referenced.json()) as { result: CardList }).result.items
    expect(items.map((item) => item.thumbnail.slice(0, 11))).toEqual([
      'nais-thumb:',
      'nais-thumb:',
      ''
    ])
    const hashes = items.slice(0, 2).map((item) => item.thumbnail.slice(11))

    // Other channels ignore the header
    const other = await post(base, 'frags:list', undefined, { 'x-nais-thumb-refs': '1' })
    expect(other.headers.get('x-nais-thumb-refs')).toBeNull()
    expect(((await other.json()) as { result: unknown }).result).toEqual(list())

    const thumbs = await fetch(`${base}/api/thumbs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'chars:list', hashes: [...hashes, '0'.repeat(32)] })
    })
    expect(thumbs.status).toBe(200)
    expect(await thumbs.json()).toEqual({
      thumbs: { [hashes[0]]: thumb('a'), [hashes[1]]: thumb('b') }
    })

    const bad = async (body: unknown, headers: Record<string, string> = {}): Promise<number> =>
      (
        await raw(
          port,
          'POST',
          '/api/thumbs',
          { 'content-type': 'application/json', ...headers },
          JSON.stringify(body)
        )
      ).status
    expect(await bad({ channel: 'frags:list', hashes: [] })).toBe(400)
    expect(await bad({ channel: 'settings:get', hashes: [] })).toBe(400)
    expect(await bad({ channel: 'chars:list', hashes: ['../x'] })).toBe(400)
    expect(await bad({ channel: 'chars:list', hashes: 'x' })).toBe(400)
    expect(
      await bad({ channel: 'chars:list', hashes: [] }, { origin: 'https://evil.example' })
    ).toBe(403)
    expect(
      (await raw(port, 'POST', '/api/thumbs', { 'content-type': 'text/plain' }, '{}')).status
    ).toBe(415)
    expect((await raw(port, 'GET', '/api/thumbs')).status).toBe(405)
  })
})

describe('server http: static files and health', () => {
  it('serves the client with long caching for hashed assets only', async () => {
    const { base } = await start()
    const index = await fetch(`${base}/`)
    expect(index.status).toBe(200)
    expect(index.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(index.headers.get('cache-control')).toBe('no-cache')
    expect(index.headers.get('x-frame-options')).toBe('DENY')
    expect(await index.text()).toContain('<title>client</title>')

    const asset = await fetch(`${base}/assets/index-abc123.js`)
    expect(asset.headers.get('content-type')).toContain('text/javascript')
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(await asset.text()).toBe('console.log(1)')

    expect((await fetch(`${base}/favicon.svg`)).headers.get('cache-control')).toBe('no-cache')
    // Extension-less paths are the single page; missing files are 404
    expect(await (await fetch(`${base}/some/route`)).text()).toContain('<title>client</title>')
    expect((await fetch(`${base}/missing.js`)).status).toBe(404)
    expect((await fetch(`${base}/api/unknown`)).status).toBe(404)
  })

  it('never serves files outside the client folder', async () => {
    const { port } = await start()
    const attempts = [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/%2E%2E%2Fsecret.txt',
      '/..%5csecret.txt',
      '/assets/..%2f..%2fsecret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      `/${encodeURIComponent(join(workDir, 'secret.txt'))}`
    ]
    for (const path of attempts) {
      const response = await raw(port, 'GET', path)
      expect(response.body, path).not.toContain(SECRET)
      expect([403, 404], path).toContain(response.status)
    }
    expect((await raw(port, 'GET', '/%2e%2e/secret.txt')).status).toBe(403)
    expect((await raw(port, 'GET', '/%E0%A4%A')).status).toBe(400)
  })

  it('reports healthy only once db:status answers with an open database', async () => {
    const { hub, base, server } = await start()
    expect((await fetch(`${base}/healthz`)).status).toBe(503)
    hub.registerHandler('db:status', () => ({ version: 20, path: 'x' }))
    const healthy = await fetch(`${base}/healthz`)
    expect(healthy.status).toBe(200)
    expect(await healthy.json()).toEqual({ ok: true, dbVersion: 20, bootId: server.bootId })
  })

  it('tells clients which process answers, and announces a restart to every stream', async () => {
    const { base, server } = await start({ bootId: 'boot-1' })
    expect(server.bootId).toBe('boot-1')
    expect(((await (await fetch(`${base}/healthz`)).json()) as { bootId?: string }).bootId).toBe(
      'boot-1'
    )
    const a = await openEvents(base, 'client-a')
    const b = await openEvents(base)
    await a.waitFor(1)
    await b.waitFor(1)
    server.announceRestart()
    await a.waitFor(2)
    await b.waitFor(2)
    for (const stream of [a, b]) {
      expect(stream.frames).toEqual([
        { event: 'nais:hello', data: '{"bootId":"boot-1"}' },
        { event: 'nais:restarting', data: '{"bootId":"boot-1"}' }
      ])
    }
    await server.close()
    await a.ended
    await b.ended
    // A server started later has a new id of its own
    const other = await start()
    expect(other.server.bootId).not.toBe('boot-1')
    expect(other.server.bootId).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe('server http: origin and host checks', () => {
  it('accepts same-host origins (any scheme) and rejects other origins for POST and SSE', async () => {
    const { hub, port } = await start()
    hub.registerHandler('test:echo', () => 'ok')
    const json = { 'content-type': 'application/json' }
    const host = `127.0.0.1:${port}`

    const cases: [Record<string, string>, number][] = [
      [{}, 200],
      [{ origin: `http://${host}` }, 200],
      // tailscale serve: https page, plain http to this server, Host kept
      [{ host: 'nas.example.ts.net', origin: 'https://nas.example.ts.net' }, 200],
      // a proxy that rewrites Host but reports the original
      [{ origin: 'https://nas.example.ts.net', 'x-forwarded-host': 'nas.example.ts.net' }, 200],
      [{ origin: 'http://evil.example' }, 403],
      [{ origin: `http://127.0.0.1:${port + 1}` }, 403],
      [{ origin: 'null' }, 403],
      [{ host: 'nas.example.ts.net', origin: 'https://nas.example.ts.net:8443' }, 403]
    ]
    for (const [headers, status] of cases) {
      const response = await raw(
        port,
        'POST',
        '/api/invoke/test:echo',
        { ...json, ...headers },
        '{}'
      )
      expect(response.status, JSON.stringify(headers)).toBe(status)
      expect(response.headers['access-control-allow-origin']).toBeUndefined()
    }

    const events = await raw(port, 'GET', '/api/events?client=x', { origin: 'http://evil.example' })
    expect(events.status).toBe(403)
  })

  it('accepts only listed hosts when NAIS_ALLOWED_HOSTS is set', async () => {
    const { parseAllowedHosts } = await import('../src/server/http/security')
    const allowedHosts = parseAllowedHosts(' NAS.example.ts.net , localhost:8585 ,')
    expect(allowedHosts).toEqual(['nas.example.ts.net', 'localhost:8585'])
    const { hub, port } = await start({ allowedHosts })
    hub.registerHandler('db:status', () => ({ version: 20 }))

    expect((await raw(port, 'GET', '/healthz', { host: 'nas.example.ts.net' })).status).toBe(200)
    expect((await raw(port, 'GET', '/healthz', { host: 'nas.example.ts.net:443' })).status).toBe(
      200
    )
    expect((await raw(port, 'GET', '/healthz', { host: 'localhost:8585' })).status).toBe(200)
    expect((await raw(port, 'GET', '/healthz', { host: 'localhost:9999' })).status).toBe(403)
    expect((await raw(port, 'GET', '/', { host: 'attacker.example' })).status).toBe(403)
    expect((await raw(port, 'GET', '/media?path=x', { host: `127.0.0.1:${port}` })).status).toBe(
      403
    )
  })
})

describe('server http: config', () => {
  it('reads port, host, static folder and allowed hosts from the environment', async () => {
    const { readServerConfig } = await import('../src/server/http/config')
    expect(readServerConfig({}, '/app')).toEqual({
      port: 8080,
      host: '127.0.0.1',
      staticDir: join('/app', 'out', 'server-client'),
      allowedHosts: null,
      uploadLimit: 2048 * 1024 * 1024
    })
    const custom = readServerConfig(
      { NAIS_PORT: '8585', NAIS_HOST: '0.0.0.0', NAIS_ALLOWED_HOSTS: 'a,b' },
      '/app'
    )
    expect(custom).toMatchObject({ port: 8585, host: '0.0.0.0', allowedHosts: ['a', 'b'] })
    expect(() => readServerConfig({ NAIS_PORT: 'http' }, '/app')).toThrow(/NAIS_PORT/)
    expect(() => readServerConfig({ NAIS_PORT: '70000' }, '/app')).toThrow(/NAIS_PORT/)
    expect(readServerConfig({ NAIS_UPLOAD_LIMIT_MB: '5' }, '/app').uploadLimit).toBe(
      5 * 1024 * 1024
    )
    expect(() => readServerConfig({ NAIS_UPLOAD_LIMIT_MB: '0' }, '/app')).toThrow(/UPLOAD/)
    expect(() => readServerConfig({ NAIS_UPLOAD_LIMIT_MB: '1.5' }, '/app')).toThrow(/UPLOAD/)
  })
})
