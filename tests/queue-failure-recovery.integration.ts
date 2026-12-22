import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../src/main/db'
import { setSetting } from '../src/main/db/settings'
import { ImageStorageError, saveOrRescueImage } from '../src/main/images/rescue'
import { isUnderImagesRoot, listImages, rescueRoot } from '../src/main/images/storage'
import { GenerationQueue } from '../src/main/queue/generation-queue'
import {
  bindSceneReservationRecovery,
  clearAllImages,
  createScene,
  enqueueReservedScenes,
  reservedTotal,
  setSceneReserves
} from '../src/main/scenes/repo'
import sharp from '../src/main/sharp'
import type { GenerationRequest, QueueHalt } from '../src/shared/types'

const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'ko' },
  BrowserWindow: {},
  dialog: {},
  safeStorage: { isEncryptionAvailable: () => false }
}))

const request = {
  prompt: 'base',
  negativePrompt: '',
  width: 832,
  height: 1216,
  seed: 7
} as GenerationRequest

const unbind: (() => void)[] = []
beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'nais3-queue-recovery-'))
  initDb()
})
afterEach(() => {
  unbind.splice(0).forEach((fn) => fn())
  closeDb()
  rmSync(environment.directory, { recursive: true, force: true })
  vi.useRealTimers()
})

/** Reserves `count` images on one scene and runs them through `generate` until the queue rests. */
async function runReserved(
  count: number,
  generate: ConstructorParameters<typeof GenerationQueue>[0]
): Promise<QueueHalt[]> {
  vi.useFakeTimers()
  setSceneReserves(createScene(1, 'Scene'), { '': count })
  const queue = new GenerationQueue(generate)
  queue.setDelayMs(0)
  const halts: QueueHalt[] = []
  queue.on('halted', (halt: QueueHalt) => halts.push(halt))
  unbind.push(bindSceneReservationRecovery(queue, () => {}))
  enqueueReservedScenes(queue, { casts: [{ castId: '', request }], seedLocked: true })
  expect(reservedTotal()).toBe(0)
  await vi.runAllTimersAsync()
  vi.useRealTimers()
  return halts
}

const failure = (message: string, shape: Record<string, unknown>): Error =>
  Object.assign(new Error(message), shape)

describe('scene reservations after a failure', () => {
  it('come back in full when there is no connection', async () => {
    const halts = await runReserved(20, async () => {
      throw failure('offline', { delivery: 'unsent' })
    })
    expect(halts).toEqual([{ reason: 'offline', stopped: 19 }])
    expect(reservedTotal()).toBe(20)
  })

  it('come back in full when Anlas ran out', async () => {
    let sent = 0
    await runReserved(10, async () => {
      sent++
      throw failure('payment required', { status: 402 })
    })
    expect(sent).toBe(1)
    expect(reservedTotal()).toBe(10)
  })

  it('come back once each when requests are cut off, and stay used for finished images', async () => {
    let sent = 0
    const halts = await runReserved(10, async () => {
      if (++sent <= 2) return '/img.png'
      throw failure('cut off', { delivery: 'unknown' })
    })
    expect(sent).toBe(5)
    expect(halts).toEqual([{ reason: 'cut off', stopped: 5, repeated: 3 }])
    expect(reservedTotal()).toBe(8)
  })

  it('stay used when NovelAI refuses the request itself', async () => {
    await runReserved(3, async () => {
      throw failure('bad request', { status: 400 })
    })
    expect(reservedTotal()).toBe(0)
  })
})

describe('a finished image whose folder cannot be written', () => {
  const png = (): Promise<Buffer> =>
    sharp({ create: { width: 64, height: 64, channels: 3, background: '#888' } })
      .png()
      .toBuffer()
  const input = async (): Promise<Parameters<typeof saveOrRescueImage>[0]> => ({
    png: await png(),
    sentPayload: '{}',
    seed: 7,
    kind: 't2i'
  })
  /** A path below a regular file can never become a folder */
  const blockFolder = (): void => {
    const file = join(environment.directory, 'not-a-folder')
    writeFileSync(file, 'x')
    setSetting('save_dir', join(file, 'images'))
  }

  it('is saved normally when the folder works', async () => {
    const { saved, haltReason } = await saveOrRescueImage(await input())
    expect(haltReason).toBeUndefined()
    expect(relative(rescueRoot(), saved.filePath).startsWith('..')).toBe(true)
  })

  it('is kept in the app library, listed in the history, and stops the queue', async () => {
    blockFolder()
    const source = await input()
    const { saved, haltReason } = await saveOrRescueImage(source)

    expect(haltReason).toContain('not-a-folder')
    expect(relative(rescueRoot(), saved.filePath).startsWith('..')).toBe(false)
    expect(readFileSync(saved.filePath).equals(source.png)).toBe(true)
    expect(isUnderImagesRoot(saved.filePath)).toBe(true)
    expect(listImages(10, 0).items.map((item) => item.filePath)).toEqual([saved.filePath])

    // Clearing the history keeps files of the save folder; a rescued one is no different
    expect(clearAllImages()).toBe(1)
    expect(existsSync(saved.filePath)).toBe(true)
  })

  it('stops the queue with a clear error when the library cannot be written either', async () => {
    blockFolder()
    writeFileSync(join(environment.directory, 'library'), 'x')
    const error = await saveOrRescueImage(await input()).catch((e) => e)
    expect(error).toBeInstanceOf(ImageStorageError)
    expect(error.haltQueue).toBe(true)
  })

  it('stops the queue when the history cannot be written, and keeps the file', async () => {
    getDb().exec('PRAGMA query_only = ON')
    const error = await saveOrRescueImage(await input()).catch((e) => e)
    getDb().exec('PRAGMA query_only = OFF')
    expect(error).toBeInstanceOf(ImageStorageError)
    // One copy in the save folder, none in the rescue folder
    expect(existsSync(rescueRoot())).toBe(false)
  })
})
