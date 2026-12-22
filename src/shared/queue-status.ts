import type { QueueItem, QueueItemDetail, QueueItemSummary } from './types'

/** How many finished (done/failed/cancelled) items the queue keeps — enough for renderer diffs and completion UI */
export const MAX_FINISHED_QUEUE_ITEMS = 50

/**
 * Tracks the order in which queue items finished. If items pile up for the whole session,
 * broadcast payloads and per-event iteration keep growing, so the oldest finished items are
 * dropped first. Pruning follows finish order rather than queue order, so a just-finished item
 * always survives its own broadcast (the renderer never misses a completion).
 */
export class FinishedQueueLog {
  private ids: string[] = []

  constructor(private readonly keep = MAX_FINISHED_QUEUE_ITEMS) {}

  /** Records a just-finished item and returns the ids that now exceed the limit and must be removed */
  record(id: string): string[] {
    this.ids.push(id)
    const overflow = this.ids.length - this.keep
    return overflow > 0 ? this.ids.splice(0, overflow) : []
  }

  /** For an item that is queued again or removed by hand: it no longer counts as finished */
  forget(ids: readonly string[]): void {
    const gone = new Set(ids)
    this.ids = this.ids.filter((id) => !gone.has(id))
  }
}

/**
 * Broadcast snapshot — the i2i/inpaint source is only needed by the generator, so it is dropped.
 * It is several MB of base64 per item, and cloning it over IPC on every state change gets
 * more expensive the longer the batch.
 */
export function queueItemSnapshot(item: QueueItem): QueueItem {
  if (!item.request.source) return { ...item }
  const request = { ...item.request }
  delete request.source
  return { ...item, request }
}

/** What is broadcast on every state change (see QueueItemSummary) */
export function queueItemSummary(item: QueueItem): QueueItemSummary {
  const { id, state, error, filePath, retrying, retryReason, request } = item
  return {
    id,
    state,
    request: request.sceneId === undefined ? {} : { sceneId: request.sceneId },
    ...(error === undefined ? {} : { error }),
    ...(filePath === undefined ? {} : { filePath }),
    ...(retrying ? { retrying, retryReason } : {})
  }
}

/** Long enough to tell images apart, short enough to send for hundreds of them */
const DETAIL_PROMPT_LENGTH = 200

/** What the queue window lists: everything unfinished, and the failures that can be tried again */
export function queueItemDetails(
  items: Iterable<QueueItem>,
  sceneName: (id: number) => string | undefined
): QueueItemDetail[] {
  const names = new Map<number, string | undefined>()
  const details: QueueItemDetail[] = []
  for (const { id, state, request } of items) {
    if (state === 'done' || state === 'cancelled') continue
    const { sceneId } = request
    if (sceneId !== undefined && !names.has(sceneId)) names.set(sceneId, sceneName(sceneId))
    const scene = sceneId === undefined ? undefined : names.get(sceneId)
    details.push({
      id,
      prompt: (request.prompt ?? '').trim().slice(0, DETAIL_PROMPT_LENGTH),
      model: request.model,
      width: request.width,
      height: request.height,
      ...(scene === undefined ? {} : { sceneName: scene })
    })
  }
  return details
}
