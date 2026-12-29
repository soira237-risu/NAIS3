import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  GenerationRequest,
  HistoryItem,
  QueueHalt,
  QueueItem,
  QueueStatus
} from '../src/shared/types'
import {
  EventLog,
  fake,
  generationRequest,
  invoke,
  startServer,
  type FakeRequest,
  type RunningServer
} from './support/server-harness'

// Retry, Anlas-guard, halt/resume and save-failure paths split out from server-generation.e2e.ts
// so Vitest runs them in parallel with the happy-path generation suite.

const dataDir = mkdtempSync(join(tmpdir(), 'nais3-server-flow-err-'))
const TOKEN = 'pst-fake-server-flow-err-token'
const PROMPT = 'w4 server flow errors, 1girl'

let server: RunningServer
let events: EventLog

function request(patch: Partial<GenerationRequest> = {}): GenerationRequest {
  return generationRequest({
    prompt: PROMPT,
    promptParts: { base: PROMPT, additional: '', detail: '' },
    negativePrompt: 'lowres',
    seed: 1000,
    ...patch
  })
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

async function generateRequests(): Promise<FakeRequest[]> {
  return (await fake.requests(server.control)).filter((r) => r.path.startsWith('/ai/generate'))
}

beforeAll(async () => {
  server = await startServer(dataDir)
  events = await EventLog.open(server.base)
  await invoke(server.base, 'nai:addAccount', { token: TOKEN, label: 'fake' })
  await invoke(server.base, 'settings:set', { key: 'anlas_guard_block_paid', value: '1' })
  await invoke(server.base, 'gen:setDelay', { ms: 0 })
}, 60_000)

afterAll(async () => {
  await events?.close()
  await server?.stop()
  rmSync(dataDir, { recursive: true, force: true })
}, 30_000)

describe('generation retry and failure paths on the server', () => {
  it('retries a 429 and succeeds', async () => {
    await fake.reset(server.control)
    await fake.fail(server.control, { path: '/ai/generate-image-stream', status: 429, count: 1 })
    const from = events.events.length
    const [id] = await enqueue(request({ seed: 4290 }))
    const [item] = await finished([id], from, 30_000)
    expect(item.state).toBe('done')
    expect(events.of<QueueStatus>('queue:changed').some((s) => itemIn(s, id)?.retrying)).toBe(true)
    const calls = (await generateRequests()).filter((c) => c.payload?.seed === 4290)
    expect(calls.map((c) => c.status)).toEqual([429, 200])
    expect((await history()).total).toBe(1)
  }, 40_000)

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
})
