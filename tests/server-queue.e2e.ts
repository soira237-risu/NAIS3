import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type {
  GenerationRequest,
  HistoryItem,
  QueueItemDetail,
  QueueStatus,
  Scene
} from '../src/shared/types'
import {
  EventLog,
  fake,
  generationRequest,
  invoke,
  startServer,
  tempDataDirs,
  type RunningServer
} from './support/server-harness'

// The queue across a real stop and start of the built server: what was waiting is still there and
// waits for the user, nothing is sent twice, and `docker stop` does not throw away the image
// NovelAI is making. NovelAI is the fake one (tests/support/fake-nai.mjs).

const SIGNAL_ON_STDIN = resolve(__dirname, 'support', 'signal-on-stdin.mjs')
const newDataDir = tempDataDirs('nais3-server-queue-')

const request = (patch: Partial<GenerationRequest> = {}): GenerationRequest =>
  generationRequest({ prompt: 'queue across a restart', seed: 100, ...patch })

const status = (server: RunningServer): Promise<QueueStatus> => invoke(server.base, 'queue:status')
const states = async (server: RunningServer): Promise<string[]> =>
  (await status(server)).items.map((item) => item.state)
const historyTotal = async (server: RunningServer): Promise<number> =>
  (
    await invoke<{ items: HistoryItem[]; total: number }>(server.base, 'images:list', {
      limit: 50,
      offset: 0
    })
  ).total
const sentSeeds = async (server: RunningServer): Promise<number[]> =>
  (await fake.requests(server.control))
    .filter((r) => r.path.startsWith('/ai/generate'))
    .map((r) => r.payload!.seed)

async function until(
  check: () => Promise<boolean>,
  what: string,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((wake) => setTimeout(wake, 50))
  }
}

/** Registers the (fake) token of a new workspace. The fake NovelAI's stream then takes about `ms` */
async function prepare(server: RunningServer, ms: number): Promise<void> {
  await invoke(server.base, 'nai:addAccount', { token: 'pst-fake-server-queue', label: 'fake' })
  await invoke(server.base, 'gen:setDelay', { ms: 0 })
  await fake.configure(server.control, { frames: 4, frameDelayMs: ms / 4 })
}

describe('stopping the server while it generates', () => {
  it('finishes the image in progress, holds the rest, and resumes without sending any twice', async () => {
    const dataDir = newDataDir()
    const first = await startServer(dataDir, { preload: [SIGNAL_ON_STDIN], stdin: true })
    const events = await EventLog.open(first.base, 'queue-stop')
    try {
      await prepare(first, 400)
      await invoke(first.base, 'queue:enqueue', { request: request(), count: 4 })
      await until(async () => (await sentSeeds(first)).length === 1, 'the first request')
      first.send('SIGTERM')
      // The clients see the image arrive before the server goes away
      const done = await events.waitFor<QueueStatus>(
        'queue:changed',
        (s) => s.items.some((item) => item.state === 'done'),
        10_000
      )
      expect(done.items.map((item) => item.state)).toEqual([
        'done',
        'pending',
        'pending',
        'pending'
      ])
      expect(await first.waitForExit()).toBe(0)
    } finally {
      await events.close()
      await first.stop()
    }

    const second = await startServer(dataDir)
    try {
      expect(await historyTotal(second)).toBe(1)
      const after = await status(second)
      expect(after).toMatchObject({ running: false, hold: { cause: 'restart' } })
      expect(after.items.map((item) => item.state)).toEqual(['held', 'held', 'held'])
      // Nothing goes out before the user asks for it
      await new Promise((wake) => setTimeout(wake, 400))
      expect(await sentSeeds(second)).toEqual([])
      await invoke(second.base, 'gen:setDelay', { ms: 0 })

      const { items } = await invoke<{ items: QueueItemDetail[] }>(second.base, 'queue:details')
      expect(items.map((item) => item.id)).toEqual(after.items.map((item) => item.id))
      expect(items[0]).toMatchObject({ prompt: 'queue across a restart', width: 832, height: 1216 })

      await invoke(second.base, 'queue:resume')
      await until(async () => (await historyTotal(second)) === 4, 'the held images')
      expect(await sentSeeds(second)).toEqual([101, 102, 103])
    } finally {
      await second.stop()
    }

    // Everything is finished, so the next start has nothing to hold
    const third = await startServer(dataDir)
    try {
      expect((await status(third)).items).toEqual([])
    } finally {
      await third.stop()
    }
  }, 90_000)
})

describe('a server that is killed while it generates', () => {
  it('tells the cut-off image apart from the ones never sent', async () => {
    const dataDir = newDataDir()
    const first = await startServer(dataDir)
    try {
      await prepare(first, 20_000)
      const source = { imageBase64: 'QUJD', strength: 0.5, noise: 0 }
      await invoke(first.base, 'queue:enqueue', { request: request(), count: 2 })
      await invoke(first.base, 'queue:enqueue', {
        request: request({ seed: 500, source }),
        count: 1
      })
      await until(async () => (await sentSeeds(first)).length === 1, 'the first request')
    } finally {
      await kill(first)
    }

    const second = await startServer(dataDir)
    try {
      const after = await status(second)
      expect(after.items.map((item) => item.state)).toEqual(['failed', 'held', 'held'])
      expect(after.items[0]).toMatchObject({ retryable: true })
      expect(after.items[0].error).toBeTruthy()

      // One image dropped, the failed one tried again
      await invoke(second.base, 'queue:cancel', { ids: [after.items[2].id] })
      await invoke(second.base, 'queue:retry', { ids: [after.items[0].id] })
      await until(async () => (await historyTotal(second)) === 1, 'the retried image')
      expect(await sentSeeds(second)).toEqual([100])
      expect((await states(second)).sort()).toEqual(['cancelled', 'done', 'held'])
    } finally {
      await second.stop()
    }
  }, 60_000)

  it('gives the reservation of a cut-off scene image back and keeps the others in the queue', async () => {
    const dataDir = newDataDir()
    const first = await startServer(dataDir)
    let sceneId = 0
    const reserved = async (server: RunningServer): Promise<number> =>
      (await invoke<{ total: number }>(server.base, 'scenes:reservedTotal')).total
    try {
      await prepare(first, 20_000)
      sceneId = (
        await invoke<{ id: number }>(first.base, 'scenes:create', {
          presetId: 1,
          name: 'Balcony'
        })
      ).id
      await invoke(first.base, 'scenes:setReserves', { id: sceneId, reserves: { '': 3 } })
      await invoke(first.base, 'scenes:enqueueReserved', {
        casts: [{ castId: '', request: request() }],
        seedLocked: true
      })
      expect(await reserved(first)).toBe(0)
      await until(async () => (await sentSeeds(first)).length === 1, 'the first request')
    } finally {
      await kill(first)
    }

    const second = await startServer(dataDir)
    try {
      const after = await status(second)
      expect(after.items.map((item) => item.state)).toEqual(['failed', 'held', 'held'])
      expect(after.items[0].retryable).toBeUndefined()
      expect(await reserved(second)).toBe(1)
      const { items } = await invoke<{ items: QueueItemDetail[] }>(second.base, 'queue:details')
      expect(items.map((item) => item.sceneName)).toEqual(Array(3).fill('Balcony'))

      await invoke(second.base, 'queue:cancel', { ids: [after.items[2].id] })
      expect(await reserved(second)).toBe(2)
      await invoke(second.base, 'queue:resume')
      await until(async () => (await historyTotal(second)) === 1, 'the held scene image')
      const { scene } = await invoke<{ scene: Scene }>(second.base, 'scenes:get', { id: sceneId })
      expect(scene.name).toBe('Balcony')
      // scenes:get answers the card as scenes:list shows it, so one card can be refreshed alone
      expect(scene.imageCount).toBe(1)
      expect(scene.thumbnailUrl).toMatch(/^nais-image:/)
      const listed = await invoke<{ items: Scene[] }>(second.base, 'scenes:list', {
        presetId: scene.presetId
      })
      expect(listed.items.find((item) => item.id === sceneId)).toEqual(scene)
      expect(await reserved(second)).toBe(2)
    } finally {
      await second.stop()
    }
  }, 60_000)
})

describe('pausing the queue from one page', () => {
  it('is shown to the other pages, sends nothing meanwhile, and goes on where it stopped', async () => {
    const server = await startServer(newDataDir())
    const events = await EventLog.open(server.base, 'queue-pause')
    try {
      await prepare(server, 400)
      await invoke(server.base, 'queue:enqueue', { request: request(), count: 3 })
      await until(async () => (await sentSeeds(server)).length === 1, 'the first request')
      await invoke(server.base, 'queue:setPaused', { paused: true })
      const paused = await events.waitFor<QueueStatus>(
        'queue:changed',
        (s) => s.paused && !s.running,
        10_000
      )
      expect(paused.items.map((item) => item.state)).toEqual(['done', 'pending', 'pending'])
      await new Promise((wake) => setTimeout(wake, 600))
      expect(await sentSeeds(server)).toEqual([100])

      await invoke(server.base, 'queue:setPaused', { paused: false })
      await until(async () => (await historyTotal(server)) === 3, 'the paused images')
      expect(await sentSeeds(server)).toEqual([100, 101, 102])
      expect((await status(server)).paused).toBe(false)
    } finally {
      await events.close()
      await server.stop()
    }
  }, 60_000)
})

/** No signal handler runs: a crash or a power cut */
async function kill(server: RunningServer): Promise<void> {
  if (!server.exited()) process.kill(server.pid, 'SIGKILL')
  await server.waitForExit()
}
