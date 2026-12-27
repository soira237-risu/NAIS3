import { app } from 'electron'
import { join } from 'path'
import type { QueueStatus } from '../../shared/types'
import type { GenerationQueue } from './generation-queue'
import { SqliteQueueStore } from './queue-store'

// The one queue of this process, for the parts of its life outside a window: bringing back what
// the last run left, and letting the image in progress finish before the server stops.

let store: SqliteQueueStore | null = null
let active: GenerationQueue | null = null

/**
 * Opens the saved queue and puts its items back, held until the user resumes them. Call it once
 * the reservation recovery is bound: an item that was cut off gives its scene reservation back.
 */
export function startQueue(
  queue: GenerationQueue,
  options: { interrupted: string; sceneExists: (id: number) => boolean }
): void {
  active = queue
  store = SqliteQueueStore.open(join(app.getPath('userData'), 'queue.db'))
  if (!store) return
  const saved = store.load()
  // A scene can only be missing when nais3.db was replaced while the app was closed
  const stale = saved.filter(
    ({ request }) => request.sceneId !== undefined && !options.sceneExists(request.sceneId)
  )
  store.remove(stale.map((item) => item.id))
  queue.restore(
    store,
    saved.filter((item) => !stale.includes(item)),
    options.interrupted
  )
}

/** Starts nothing new and waits for the image NovelAI is making right now, which is already paid */
export async function finishCurrentImage(timeoutMs: number): Promise<void> {
  await active?.drain(timeoutMs)
}

/** What 'queue:status' answers, for the server's event streams; undefined before the queue starts */
export function currentQueueStatus(): QueueStatus | undefined {
  return active?.summary()
}

export function closeQueue(): void {
  store?.close()
  store = null
  active = null
}
