import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HistoryItem, QueueItem, QueueStatus } from '../src/shared/types'
import {
  EventLog,
  fake,
  generationRequest,
  invoke,
  startServer,
  type RunningServer
} from './support/server-harness'

// Runs the full exponential-backoff 500 retry exhaustion test in its own fork so its real
// backoff waits overlap with the rest of the server e2e suite.

const dataDir = mkdtempSync(join(tmpdir(), 'nais3-server-flow-500-'))
let server: RunningServer
let events: EventLog

beforeAll(async () => {
  server = await startServer(dataDir)
  events = await EventLog.open(server.base)
  await invoke(server.base, 'nai:addAccount', {
    token: 'pst-fake-server-flow-500-token',
    label: 'fake'
  })
  await invoke(server.base, 'gen:setDelay', { ms: 0 })
}, 60_000)

afterAll(async () => {
  await events?.close()
  await server?.stop()
  rmSync(dataDir, { recursive: true, force: true })
}, 30_000)

function itemIn(status: QueueStatus, id: string): QueueItem | undefined {
  return status.items.find((item) => item.id === id)
}

async function finished(id: string, from: number, timeoutMs = 45_000): Promise<QueueItem> {
  const terminal = new Set(['done', 'failed', 'cancelled'])
  const status = await events.waitFor<QueueStatus>(
    'queue:changed',
    (s) => terminal.has(itemIn(s, id)?.state ?? ''),
    timeoutMs,
    from
  )
  return itemIn(status, id)!
}

async function historyTotal(): Promise<number> {
  return (
    await invoke<{ items: HistoryItem[]; total: number }>(server.base, 'images:list', {
      limit: 50,
      offset: 0
    })
  ).total
}

describe('server retry exhaustion on repeated 500s', () => {
  it('marks an item failed when NovelAI keeps answering 500, and keeps serving', async () => {
    await fake.reset(server.control)
    // The first try and all three retries fail
    await fake.fail(server.control, { path: '/ai/generate-image-stream', status: 500, count: 4 })
    const from = events.events.length
    const { ids } = await invoke<{ ids: string[] }>(server.base, 'queue:enqueue', {
      request: generationRequest({ prompt: '500 retry exhaustion', seed: 5500 }),
      count: 1
    })
    const item = await finished(ids[0], from)
    expect(item.state).toBe('failed')
    expect(item.error).toContain('500')
    expect(item.filePath).toBeUndefined()

    const calls = (await fake.requests(server.control)).filter((r) =>
      r.path.startsWith('/ai/generate')
    )
    expect(calls.map((c) => c.status)).toEqual([500, 500, 500, 500])
    expect(server.exited()).toBe(false)
    expect((await fetch(`${server.base}/healthz`)).status).toBe(200)
    expect(await historyTotal()).toBe(0)

    // The queue keeps working afterwards
    const next = events.events.length
    const after = await invoke<{ ids: string[] }>(server.base, 'queue:enqueue', {
      request: generationRequest({ prompt: '500 recovery', seed: 5501 }),
      count: 1
    })
    expect((await finished(after.ids[0], next)).state).toBe('done')
    expect(await historyTotal()).toBe(1)
  }, 60_000)
})
