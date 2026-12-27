import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  applyQueuePatch,
  QueueDigest,
  type QueueBase,
  type QueuePatchFrame,
  type QueueSnapshotFrame
} from '../src/shared/queue-patch'
import type { GenerationRequest, QueueStatus } from '../src/shared/types'
import { EventLog, fake, invoke, startServer, type RunningServer } from './support/server-harness'

// The queue as patches (shared/queue-patch.ts) from the built server: a page that rebuilds the
// status from them sees every status a page that gets the whole status sees, in the same order,
// and a new stream after a restart starts from the saved queue.

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const request: GenerationRequest = {
  prompt: 'queue patches',
  negativePrompt: '',
  model: 'nai-diffusion-5-curated',
  width: 832,
  height: 1216,
  steps: 23,
  cfgScale: 7,
  cfgRescale: 0,
  sampler: 'k_euler_ancestral',
  noiseSchedule: 'karras',
  seed: 7,
  variety: false,
  qualityToggle: true,
  ucPreset: 0,
  characterPrompts: [],
  useCoords: false
}

/** The statuses a patch stream gives, rebuilt and checked against each digest as the web client does */
function rebuilt(log: EventLog): {
  first: QueueSnapshotFrame | undefined
  statuses: QueueStatus[]
} {
  let base: QueueBase | null = null
  let first: QueueSnapshotFrame | undefined
  const statuses: QueueStatus[] = []
  const digest = new QueueDigest()
  for (const { channel, data } of log.events) {
    if (channel === 'queue:snapshot') {
      first ??= data as QueueSnapshotFrame
      base = { seq: first.seq, status: first.status }
      if (digest.of(first.status.items) !== first.digest) throw new Error('snapshot digest')
    } else if (channel === 'queue:patch') {
      const frame = data as QueuePatchFrame
      base = applyQueuePatch(base, frame)
      if (!base) throw new Error(`patch ${frame.seq} does not follow`)
      if (digest.of(base.status.items) !== frame.digest) {
        throw new Error(`patch ${frame.seq} does not match its digest`)
      }
      statuses.push(base.status)
    } else if (channel === 'queue:changed') {
      throw new Error('a patch stream got the whole status')
    }
  }
  return { first, statuses }
}

const status = (server: RunningServer): Promise<QueueStatus> => invoke(server.base, 'queue:status')

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((wake) => setTimeout(wake, 50))
  }
}

describe('queue patches from the server', () => {
  it('rebuild every status the whole-status stream gets, also after a restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'nais3-server-queue-patch-'))
    dirs.push(dataDir)
    const first = await startServer(dataDir)
    const whole = await EventLog.open(first.base, 'whole')
    const patched = await EventLog.open(first.base, 'patched&queue=patch')
    let ids: string[]
    try {
      await invoke(first.base, 'nai:addAccount', { token: 'pst-fake-queue-patch', label: 'fake' })
      await fake.configure(first.control, { frames: 2, frameDelayMs: 50 })
      await invoke(first.base, 'gen:setDelay', { ms: 0 })
      const opened = rebuilt(patched).first
      expect(opened).toMatchObject({ status: { items: [] } })
      await invoke(first.base, 'queue:enqueue', { request, count: 3 })
      await whole.waitFor<QueueStatus>(
        'queue:changed',
        (s) => !s.running && s.items.length === 3 && s.items.every((item) => item.state === 'done')
      )
      // a long batch that is held when the server stops
      await fake.configure(first.control, { frames: 2, frameDelayMs: 1000 })
      ;({ ids } = await invoke<{ ids: string[] }>(first.base, 'queue:enqueue', {
        request,
        count: 40
      }))
      await until(async () => (await status(first)).items.length === 43, 'the second batch')
      await invoke(first.base, 'queue:cancel', { ids: [ids[5]] })
      const final = await status(first)
      const cancelled = (s: QueueStatus | undefined): boolean => s?.items[8]?.state === 'cancelled'
      await until(
        () =>
          cancelled(whole.of<QueueStatus>('queue:changed').at(-1)) &&
          cancelled(rebuilt(patched).statuses.at(-1)),
        'both streams'
      )
      const fromPatches = rebuilt(patched).statuses
      // The same statuses, down to key order and left-out fields
      expect(fromPatches.map((s) => JSON.stringify(s))).toEqual(
        whole.of<QueueStatus>('queue:changed').map((s) => JSON.stringify(s))
      )
      expect(fromPatches.length).toBeGreaterThan(6)
      // the long batch is still running: its patches carry only what changed
      const sizes = patched.events
        .filter((e) => e.channel === 'queue:patch')
        .map((e) => JSON.stringify(e.data).length)
      expect(Math.min(...sizes)).toBeLessThan(400)
      expect(final.items.length).toBeGreaterThan(30)
    } finally {
      await whole.close()
      await patched.close()
      await first.stop()
    }

    const second = await startServer(dataDir)
    const again = await EventLog.open(second.base, 'again&queue=patch')
    try {
      const saved = await status(second)
      expect(saved.hold).toEqual({ cause: 'restart' })
      expect(saved.items.length).toBeGreaterThan(30)
      await until(() => rebuilt(again).first !== undefined, 'the snapshot')
      expect(rebuilt(again).first?.status).toEqual(saved)
      await invoke(second.base, 'queue:cancel', { ids: saved.items.map((item) => item.id) })
      await until(async () => rebuilt(again).statuses.length > 0, 'the cancel')
      expect(rebuilt(again).statuses.at(-1)).toEqual(await status(second))
    } finally {
      await again.close()
      await second.stop()
    }
  }, 90_000)
})
