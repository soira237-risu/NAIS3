import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  GenerationRequest,
  HistoryItem,
  ImageMetadata,
  QueueHalt,
  QueueItem,
  QueueStatus
} from '../src/shared/types'
import {
  EventLog,
  fake,
  invoke,
  pngTextChunks,
  startServer,
  type FakeRequest,
  type RunningServer
} from './support/server-harness'

// The generation flow end to end against the built server (out/server, `pnpm run build:server`)
// with a fake NovelAI preloaded into its process (tests/support/fake-nai.mjs). Everything is
// driven over HTTP, the way the web client does: invoke → queue → SSE progress → file + DB row →
// /media → restart. Run with `pnpm run test:server`.
//
// What this proves is the server's side of the flow against a fake that speaks NovelAI's wire
// formats; the real service is never contacted.

const dataDir = mkdtempSync(join(tmpdir(), 'nais3-server-flow-'))
const TOKEN = 'pst-fake-server-flow-token'
const SEED = 1_234_567
const PROMPT = 'w4 server flow, 1girl, red ribbon'

let server: RunningServer
let events: EventLog

function request(patch: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    prompt: PROMPT,
    promptParts: { base: 'w4 server flow', additional: '1girl', detail: 'red ribbon' },
    negativePrompt: 'lowres',
    model: 'nai-diffusion-5-curated',
    width: 832,
    height: 1216,
    steps: 23,
    cfgScale: 7,
    cfgRescale: 0,
    sampler: 'k_euler_ancestral',
    noiseSchedule: 'karras',
    seed: SEED,
    variety: false,
    qualityToggle: true,
    ucPreset: 0,
    characterPrompts: [],
    useCoords: false,
    ...patch
  }
}

async function enqueue(req: GenerationRequest, count = 1): Promise<string[]> {
  const result = await invoke<{ ids: string[]; blocked?: string }>(server.base, 'queue:enqueue', {
    request: req,
    count
  })
  expect(result.blocked).toBeUndefined()
  expect(result.ids).toHaveLength(count)
  return result.ids
}

function itemIn(status: QueueStatus, id: string): QueueItem | undefined {
  return status.items.find((item) => item.id === id)
}

/** Waits until every id has finished (done/failed/cancelled) and returns the final items. */
async function finished(ids: string[], from = 0, timeoutMs = 30_000): Promise<QueueItem[]> {
  const terminal = new Set(['done', 'failed', 'cancelled'])
  const status = await events.waitFor<QueueStatus>(
    'queue:changed',
    (s) => ids.every((id) => terminal.has(itemIn(s, id)?.state ?? '')),
    timeoutMs,
    from
  )
  return ids.map((id) => itemIn(status, id)!)
}

async function history(): Promise<{ items: HistoryItem[]; total: number }> {
  return invoke(server.base, 'images:list', { limit: 50, offset: 0 })
}

/** The URL the web client puts in <img>: nais-image://local/?… → /media?… */
function mediaUrl(url: string): string {
  expect(url.startsWith('nais-image://local/')).toBe(true)
  return `${server.base}/media${url.slice('nais-image://local/'.length)}`
}

async function generateRequests(): Promise<FakeRequest[]> {
  return (await fake.requests(server.control)).filter((r) => r.path.startsWith('/ai/generate'))
}

beforeAll(async () => {
  server = await startServer(dataDir)
  events = await EventLog.open(server.base)
}, 60_000)

afterAll(async () => {
  await events?.close()
  await server?.stop()
  rmSync(dataDir, { recursive: true, force: true })
}, 30_000)

describe('generation flow on the server with a fake NovelAI', () => {
  let first: { id: string; filePath: string; history: HistoryItem }

  it('is healthy and has no images yet', async () => {
    const health = await fetch(`${server.base}/healthz`)
    expect(health.status).toBe(200)
    expect((await history()).total).toBe(0)
  })

  it('keeps the worker-backed channels working with the fake preloaded', async () => {
    // The preload runs in worker threads too; it must not break them (tokenizer, tag search)
    const tokens = await invoke<{ counts: number[] }>(server.base, 'tokens:count', {
      texts: ['1girl, red ribbon'],
      model: 'nai-diffusion-5-curated'
    })
    expect(tokens.counts[0]).toBeGreaterThan(0)
    const tags = await invoke<{ items: { tag: string }[] }>(server.base, 'tags:search', {
      query: 'girl',
      limit: 5
    })
    expect(Array.isArray(tags.items)).toBe(true)
    // Only the main thread answers and records; workers started above opened no control server
    expect(server.output().match(/\[fake-nai\] control /g)).toHaveLength(1)
  })

  it('rejects an invalid token and registers a valid one', async () => {
    const invalid = await invoke<{ valid: boolean; error?: string }>(
      server.base,
      'nai:addAccount',
      { token: 'not-a-token', label: 'bad' }
    )
    expect(invalid.valid).toBe(false)

    const added = await invoke<{
      valid: boolean
      accountId: string
      subscription: { tier: string; anlasFixed: number; anlasPurchased: number }
    }>(server.base, 'nai:addAccount', { token: TOKEN, label: 'fake' })
    expect(added.valid).toBe(true)
    expect(added.accountId).toMatch(/\S/)
    expect(added.subscription).toMatchObject({
      tier: 'opus',
      anlasFixed: 10000,
      anlasPurchased: 500
    })

    const balance = await invoke<{ anlas: number; tier: string }>(server.base, 'nai:balance')
    expect(balance).toMatchObject({ anlas: 10500, tier: 'opus' })

    const calls = await fake.requests(server.control)
    expect(calls.map((c) => [c.path, c.status])).toEqual([
      ['/user/subscription', 401],
      ['/user/subscription', 200],
      ['/user/subscription', 200]
    ])
    expect(calls.every((c) => c.hasAuthorization)).toBe(true)
    expect(calls[1].token).toBe(TOKEN)
  })

  it('generates one image with streamed progress and saves it', async () => {
    // Only free requests may go out — the guard must let this one through
    await invoke(server.base, 'settings:set', { key: 'anlas_guard_block_paid', value: '1' })
    // A page that asks for it pulls previews; the others (older pages) get them inline as before
    const puller = await EventLog.open(server.base, 'puller', 'previews=pull')
    const from = events.events.length
    const pullFrom = puller.events.length
    const [id] = await enqueue(request())

    const inline = await events.waitFor<{ id: string; previewPng?: string; previewSeq?: unknown }>(
      'generation:progress',
      (p) => p.id === id && Boolean(p.previewPng),
      20_000,
      from
    )
    expect(inline.previewSeq).toBeUndefined()
    const progress = await puller.waitFor<{ id: string; previewSeq?: number; previewPng?: string }>(
      'generation:progress',
      (p) => p.id === id && typeof p.previewSeq === 'number',
      20_000,
      pullFrom
    )
    expect(progress.previewPng).toBeUndefined()
    const pulled = await fetch(`${server.base}/api/preview`)
    expect(pulled.status).toBe(200)
    expect(pulled.headers.get('x-nais-preview-id')).toBe(id)
    expect(Number(pulled.headers.get('x-nais-preview-seq'))).toBeGreaterThanOrEqual(
      progress.previewSeq!
    )
    for (const preview of [
      Buffer.from(inline.previewPng!, 'base64'),
      Buffer.from(await pulled.arrayBuffer())
    ]) {
      const previewMeta = await sharp(preview).metadata()
      expect(previewMeta.format).toBe('png')
      expect([previewMeta.width, previewMeta.height]).toEqual([832, 1216])
    }

    const [item] = await finished([id], from)
    expect(item.state).toBe('done')
    expect(item.filePath).toBeTruthy()

    const states = events
      .of<QueueStatus>('queue:changed')
      .slice(0)
      .map((s) => itemIn(s, id)?.state)
      .filter(Boolean)
    expect(states).toContain('pending')
    expect(states).toContain('generating')
    const steps = events
      .of<{ id: string; stepIx: number; totalSteps: number }>('generation:progress')
      .filter((p) => p.id === id)
    expect(steps.length).toBe(4)
    expect(steps.every((p) => p.totalSteps === 23)).toBe(true)
    expect(steps.map((p) => p.stepIx)).toEqual(
      [...steps.map((p) => p.stepIx)].sort((a, b) => a - b)
    )
    // Every step went to both streams: the picture inline on the old one, its number on this one
    const pulledSteps = puller
      .of<{ id: string; stepIx: number; previewSeq?: number }>('generation:progress')
      .filter((p) => p.id === id)
    await puller.close()
    expect(pulledSteps.map((p) => p.stepIx)).toEqual(steps.map((p) => p.stepIx))
    expect(pulledSteps.some((p) => 'previewPng' in p)).toBe(false)
    expect(pulledSteps.map((p) => typeof p.previewSeq === 'number')).toEqual(
      steps.map((p) => typeof (p as { previewPng?: unknown }).previewPng === 'string')
    )
    // The balance is re-read after a generation and pushed to every client
    await events.waitFor('anlas:balance', () => true, 10_000, from)

    const list = await history()
    expect(list.total).toBe(1)
    expect(list.items[0].filePath).toBe(item.filePath)
    first = { id, filePath: item.filePath!, history: list.items[0] }
  })

  it('serves the thumbnail and the original through /media', async () => {
    const thumb = await fetch(mediaUrl(first.history.thumbnailUrl!))
    expect(thumb.status).toBe(200)
    expect(thumb.headers.get('content-type')).toBe('image/webp')
    const thumbMeta = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()
    expect(thumbMeta.format).toBe('webp')
    // 640px box, same aspect ratio as 832×1216
    expect(thumbMeta.height).toBe(640)
    expect(Math.abs(thumbMeta.width! - Math.round((640 * 832) / 1216))).toBeLessThanOrEqual(1)

    const original = await fetch(`${server.base}/media?path=${encodeURIComponent(first.filePath)}`)
    expect(original.status).toBe(200)
    expect(original.headers.get('content-type')).toBe('image/png')
    const bytes = Buffer.from(await original.arrayBuffer())
    const meta = await sharp(bytes).metadata()
    expect([meta.width, meta.height]).toEqual([832, 1216])
    expect(bytes.equals(readFileSync(first.filePath))).toBe(true)

    // Paths outside the images root stay forbidden
    const outside = await fetch(
      `${server.base}/media?path=${encodeURIComponent(join(dataDir, 'app', 'nais3.db'))}`
    )
    expect(outside.status).toBe(403)
  })

  it('stores the file under pictures/NAIS3 with NovelAI and NAIS3 metadata', async () => {
    const root = join(dataDir, 'pictures', 'NAIS3')
    const rel = relative(root, first.filePath)
    expect(rel.startsWith('..')).toBe(false)
    const month = new Date().toISOString().slice(0, 7)
    expect(rel.split(sep)).toEqual([
      'NAIS3_output',
      month,
      expect.stringMatching(`_${SEED}\\.png$`)
    ])
    expect(existsSync(first.filePath)).toBe(true)

    const text = pngTextChunks(readFileSync(first.filePath))
    expect(text.Software).toBe('NovelAI')
    expect(JSON.parse(text.Comment)).toMatchObject({ seed: SEED, width: 832, height: 1216 })
    // NAIS3 adds its own split-prompt chunk to the PNG it saves
    const local = JSON.parse(Buffer.from(text['nais3-params'], 'base64').toString('utf-8'))
    expect(local.promptParts).toMatchObject({
      base: 'w4 server flow',
      additional: '1girl',
      detail: 'red ribbon',
      negative: 'lowres'
    })

    const read = await invoke<{ meta?: ImageMetadata; error?: string }>(
      server.base,
      'images:readMetadata',
      { filePath: first.filePath }
    )
    expect(read.error).toBeUndefined()
    expect(read.meta!.prompt).toContain(PROMPT)
    expect(read.meta).toMatchObject({ seed: SEED, width: 832, height: 1216, steps: 23 })
    expect(read.meta!.promptParts).toMatchObject({ base: 'w4 server flow', detail: 'red ribbon' })
  })

  it('sent NovelAI the requested prompt, size and seed on the streaming endpoint', async () => {
    const [call] = await generateRequests()
    expect(call.path).toBe('/ai/generate-image-stream')
    expect(call.method).toBe('POST')
    expect(call.hasAuthorization).toBe(true)
    expect(call.token).toBe(TOKEN)
    expect(call.accept).toBe('application/x-msgpack')
    expect(call.completed).toBe(true)
    expect(call.payload).toMatchObject({
      action: 'generate',
      model: 'nai-diffusion-5-curated',
      width: 832,
      height: 1216,
      seed: SEED,
      steps: 23,
      n_samples: 1,
      stream: 'msgpack'
    })
    expect(call.payload!.input).toContain(PROMPT)
  })

  it('uses the zip endpoint when streaming is off', async () => {
    await invoke(server.base, 'settings:set', { key: 'gen_streaming', value: '0' })
    try {
      await fake.reset(server.control)
      const from = events.events.length
      const [id] = await enqueue(request({ seed: 777, width: 1024, height: 1024 }))
      const [item] = await finished([id], from)
      expect(item.state).toBe('done')
      expect(events.of<{ id: string }>('generation:progress').some((p) => p.id === id)).toBe(false)

      const [call] = await generateRequests()
      expect(call.path).toBe('/ai/generate-image')
      expect(call.payload).toMatchObject({ seed: 777, width: 1024, height: 1024 })
      expect(call.payload!.stream).toBeUndefined()

      const meta = await sharp(readFileSync(item.filePath!)).metadata()
      expect([meta.width, meta.height]).toEqual([1024, 1024])
      expect((await history()).total).toBe(2)
    } finally {
      await invoke(server.base, 'settings:set', { key: 'gen_streaming', value: '1' })
    }
  })

  it('generates a batch of three with consecutive seeds', async () => {
    await fake.reset(server.control)
    const from = events.events.length
    const ids = await enqueue(request({ seed: 5000 }), 3)
    const items = await finished(ids, from, 40_000)
    expect(items.map((i) => i.state)).toEqual(['done', 'done', 'done'])
    expect(new Set(items.map((i) => i.filePath)).size).toBe(3)

    const calls = await generateRequests()
    expect(calls.map((c) => c.payload!.seed)).toEqual([5000, 5001, 5002])
    expect((await history()).total).toBe(5)
  }, 60_000)

  it('cancels a running item and the pending ones', async () => {
    await fake.reset(server.control)
    // Long enough that the first item is still streaming when it is cancelled
    await fake.configure(server.control, { frames: 20, frameDelayMs: 200 })
    const from = events.events.length
    const ids = await enqueue(request({ seed: 9000 }), 3)
    await events.waitFor<{ id: string }>(
      'generation:progress',
      (p) => p.id === ids[0],
      10_000,
      from
    )

    await invoke(server.base, 'queue:cancel', { ids })
    const items = await finished(ids, from)
    expect(items.map((i) => i.state)).toEqual(['cancelled', 'cancelled', 'cancelled'])

    // Only the first one reached NovelAI, and its stream was cut off
    await new Promise((r) => setTimeout(r, 500))
    const calls = await generateRequests()
    expect(calls).toHaveLength(1)
    expect(calls[0].payload!.seed).toBe(9000)
    expect(calls[0].aborted).toBe(true)
    expect(calls[0].completed).not.toBe(true)
    expect((await history()).total).toBe(5)
    await fake.reset(server.control)
  })

  it('retries a 429 and succeeds', async () => {
    await fake.fail(server.control, { path: '/ai/generate-image-stream', status: 429, count: 1 })
    const from = events.events.length
    const [id] = await enqueue(request({ seed: 4290 }))
    const [item] = await finished([id], from, 30_000)
    expect(item.state).toBe('done')
    expect(
      events
        .of<QueueStatus>('queue:changed')
        .slice(0)
        .some((s) => itemIn(s, id)?.retrying)
    ).toBe(true)
    const calls = (await generateRequests()).filter((c) => c.payload?.seed === 4290)
    expect(calls.map((c) => c.status)).toEqual([429, 200])
    expect((await history()).total).toBe(6)
  }, 40_000)

  it('marks an item failed when NovelAI keeps answering 500, and keeps serving', async () => {
    await fake.reset(server.control)
    // The first try and all three retries fail
    await fake.fail(server.control, { path: '/ai/generate-image-stream', status: 500, count: 4 })
    const from = events.events.length
    const [id] = await enqueue(request({ seed: 5500 }))
    const [item] = await finished([id], from, 45_000)
    expect(item.state).toBe('failed')
    expect(item.error).toContain('500')
    expect(item.filePath).toBeUndefined()

    const calls = await generateRequests()
    expect(calls.map((c) => c.status)).toEqual([500, 500, 500, 500])
    expect(server.exited()).toBe(false)
    expect((await fetch(`${server.base}/healthz`)).status).toBe(200)
    expect((await history()).total).toBe(6)

    // The queue keeps working afterwards
    const next = events.events.length
    const [after] = await enqueue(request({ seed: 5501 }))
    expect((await finished([after], next))[0].state).toBe('done')
    expect((await history()).total).toBe(7)
  }, 60_000)

  it('blocks a paid request before it is sent when only free generation is allowed', async () => {
    await fake.reset(server.control)
    const result = await invoke<{ ids: string[]; blocked?: string }>(server.base, 'queue:enqueue', {
      request: request({ seed: 4000, steps: 40 }),
      count: 1
    })
    expect(result.ids).toEqual([])
    expect(result.blocked).toBeTruthy()
    expect(await generateRequests()).toHaveLength(0)
  })

  it('holds the whole batch after one request when Anlas ran out, and resumes it', async () => {
    await fake.reset(server.control)
    await fake.fail(server.control, { path: '/ai/generate-image-stream', status: 402, count: 5 })
    const from = events.events.length
    const ids = await enqueue(request({ seed: 4020 }), 5)
    const halt = await events.waitFor<QueueHalt>('queue:halted', () => true, 20_000, from)
    expect(halt).toMatchObject({ stopped: 0, held: 5 })
    expect(halt.reason).toContain('402')
    const status = await invoke<QueueStatus>(server.base, 'queue:status')
    expect(ids.map((id) => itemIn(status, id)?.state)).toEqual(Array(5).fill('held'))
    expect(status.hold).toEqual({ cause: 'halt', reason: halt.reason })
    expect(await generateRequests()).toHaveLength(1)

    await fake.reset(server.control)
    await invoke(server.base, 'queue:resume')
    const items = await finished(ids, from)
    expect(items.map((i) => i.state)).toEqual(Array(5).fill('done'))
    expect((await generateRequests()).map((r) => r.payload!.seed)).toEqual([
      4020, 4021, 4022, 4023, 4024
    ])
  })

  it('sends the same wildcard line again when it retries', async () => {
    await fake.reset(server.control)
    const { id: fragment } = await invoke<{ id: number }>(server.base, 'frags:create', {
      name: 'retrylines',
      folderId: null
    })
    await invoke(server.base, 'frags:update', {
      id: fragment,
      patch: { content: 'line one\nline two\nline three' }
    })
    await fake.fail(server.control, { path: '/ai/generate-image-stream', status: 503, count: 1 })
    const from = events.events.length
    const prompt = 'x, <*retrylines>'
    const promptParts = { base: prompt, additional: '', detail: '' }
    const ids = await enqueue(request({ seed: 5030, prompt, promptParts }), 3)
    const items = await finished(ids, from, 40_000)
    expect(items.map((i) => i.state)).toEqual(['done', 'done', 'done'])
    const lines = (await generateRequests()).map(
      (c) => /line (one|two|three)/.exec(c.payload!.input)?.[1]
    )
    expect(lines).toEqual(['one', 'one', 'two', 'three'])
  }, 60_000)

  it('keeps a finished image and stops when the save folder cannot be written', async () => {
    await fake.reset(server.control)
    const total = (await history()).total
    const file = join(dataDir, 'not-a-folder')
    writeFileSync(file, 'x')
    await invoke(server.base, 'settings:set', { key: 'save_dir', value: join(file, 'images') })
    try {
      const from = events.events.length
      const ids = await enqueue(request({ seed: 6060 }), 3)
      const halt = await events.waitFor<QueueHalt>('queue:halted', () => true, 20_000, from)
      expect(halt).toMatchObject({ stopped: 0, held: 2 })
      const status = await invoke<QueueStatus>(server.base, 'queue:status')
      const items = ids.map((id) => itemIn(status, id)!)
      expect(items.map((i) => i.state)).toEqual(['done', 'held', 'held'])
      expect(await generateRequests()).toHaveLength(1)
      await invoke(server.base, 'queue:cancel', { ids: ids.slice(1) })

      // The paid image is in the history and can be opened
      const list = await history()
      expect(list.total).toBe(total + 1)
      expect(list.items[0].filePath).toBe(items[0].filePath)
      const original = await fetch(
        `${server.base}/media?path=${encodeURIComponent(items[0].filePath!)}`
      )
      expect(original.status).toBe(200)
      expect((await sharp(Buffer.from(await original.arrayBuffer())).metadata()).width).toBe(832)
    } finally {
      await invoke(server.base, 'settings:set', { key: 'save_dir', value: '' })
    }
  })

  it('keeps the history and the files across a server restart', async () => {
    const before = await history()
    await events.close()
    await server.stop()

    server = await startServer(dataDir)
    events = await EventLog.open(server.base)
    const after = await history()
    expect(after.total).toBe(before.total)
    expect(after.items.map((i) => i.filePath)).toEqual(before.items.map((i) => i.filePath))

    const original = await fetch(`${server.base}/media?path=${encodeURIComponent(first.filePath)}`)
    expect(original.status).toBe(200)
    const thumb = await fetch(mediaUrl(after.items.at(-1)!.thumbnailUrl!))
    expect(thumb.status).toBe(200)
    const read = await invoke<{ meta?: ImageMetadata }>(server.base, 'images:readMetadata', {
      filePath: first.filePath
    })
    expect(read.meta!.seed).toBe(SEED)
  }, 60_000)
})
