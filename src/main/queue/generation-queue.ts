import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import {
  normalizeDelayMs,
  normalizeDelayRandomization,
  randomizedGenerationDelayMs
} from '../../shared/generation-delay'
import { FinishedQueueLog, queueItemSnapshot, queueItemSummary } from '../../shared/queue-status'
import { applyRandomCharacterPrompt } from '../../shared/random-character'
import type {
  CharacterPromptInput,
  GenerationDelayRandomization,
  GenerationRequest,
  QueueHalt,
  QueueItem,
  QueueStatus,
  SceneReservation
} from '../../shared/types'
import { classifyFailure, MAX_SERVICE_FAILURES_IN_A_ROW, RetryBudget } from './failure-policy'

/** Kept for one queue item across its retries; the generator writes into it */
export interface GenerationContext {
  /**
   * The request after wildcards and comments were resolved. Resolving again on a retry would move
   * sequential wildcards on, so the failed line would never be generated.
   */
  prepared?: GenerationRequest
  /** Set when this item succeeded but the queue must stop after it (shown to the user) */
  haltAfter?: string
}

/**
 * 생성 큐. 메인 프로세스 상주 — 렌더러가 리로드/크래시해도 큐는 살아있다.
 *
 * NAIS2에서 고치는 버그들의 구조적 해결 지점:
 * - 예약 취소 후 재예약 시 UI와 실제 큐 상태 불일치 → 큐가 단일 진실 공급원, UI는 'changed' 구독만
 * - 씬 모드에서 생성 지연시간 미적용 → 지연은 큐 루프 한 곳에서만 적용
 */
export class GenerationQueue extends EventEmitter {
  private items = new Map<string, QueueItem>()
  private controllers = new Map<string, AbortController>()
  private finished = new FinishedQueueLog()
  private running = false
  /** Items in a row that failed because of NovelAI or the connection */
  private serviceFailures = 0
  private delayMs = 600
  private delayRandomization: GenerationDelayRandomization = {
    enabled: false,
    minusMs: 0,
    plusMs: 0
  }

  constructor(
    private readonly generate: (
      request: GenerationRequest,
      id: string,
      signal: AbortSignal,
      context: GenerationContext
    ) => Promise<string>,
    private readonly random: () => number = Math.random
  ) {
    super()
  }

  enqueue(
    request: GenerationRequest,
    count: number,
    randomCharacterPrompts: readonly CharacterPromptInput[] = []
  ): string[] {
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
      const id = randomUUID()
      // 배치는 장마다 시드+i — 같은 시드 N장(동일 그림 N장) 방지, 시드 고정 시에도 각 장 재현 가능
      const seededRequest =
        i === 0 ? request : { ...request, seed: (request.seed + i) % 4294967296 }
      const req = applyRandomCharacterPrompt(seededRequest, randomCharacterPrompts)
      // Each item owns its request object so detachDeletedScenes can edit one item in place.
      this.items.set(id, { id, state: 'pending', request: { ...req } })
      ids.push(id)
    }
    this.emitChanged()
    void this.run()
    return ids
  }

  /** Publish a batch only after its synchronous reservation commit succeeds. */
  enqueueRequests(
    requests: GenerationRequest[],
    commit: () => void,
    reservations?: SceneReservation[]
  ): string[] {
    if (reservations && reservations.length !== requests.length) {
      throw new Error('Reservation count must match request count')
    }
    const entries = requests.map((request, index): QueueItem => ({
      id: randomUUID(),
      state: 'pending',
      request: { ...request },
      ...(reservations ? { reservation: reservations[index] } : {})
    }))
    try {
      for (const item of entries) this.items.set(item.id, item)
      commit()
    } catch (error) {
      for (const item of entries) this.items.delete(item.id)
      throw error
    }
    if (entries.length > 0) {
      this.emitChanged()
      void this.run()
    }
    return entries.map((item) => item.id)
  }

  cancel(ids: string[]): void {
    const cancelled: QueueItem[] = []
    for (const id of ids) {
      const item = this.items.get(id)
      if (item && item.state === 'pending') {
        item.state = 'cancelled'
        this.markFinished(item)
        cancelled.push(item)
      } else if (item && item.state === 'generating') {
        this.controllers.get(id)?.abort()
      }
    }
    if (cancelled.length > 0) this.emit('cancelled', cancelled)
    this.emitChanged()
  }

  /** 대기 중인 항목을 모두 취소로 돌리고 돌려준다 ('cancelled' 이벤트는 호출한 쪽이 낸다) */
  private cancelPending(): QueueItem[] {
    const cancelled: QueueItem[] = []
    for (const item of this.items.values()) {
      if (item.state !== 'pending') continue
      item.state = 'cancelled'
      cancelled.push(item)
    }
    for (const item of cancelled) this.markFinished(item)
    return cancelled
  }

  /**
   * Called after scenes are deleted or replaced (single/bulk/preset delete, backup restore).
   * SQLite may reuse the numeric IDs, so nothing in the queue may keep pointing at them:
   * - reservations are dropped (there is no scene to give them back to),
   * - pending items are cancelled through the normal cancel path (no Anlas spent),
   * - in-flight items lose their sceneId, so the paid image is saved to plain history.
   *   The generator reads `request.sceneId` from the item-owned request at save time.
   * Idempotent: calling it again for the same IDs changes nothing.
   */
  detachDeletedScenes(sceneIds: readonly number[]): void {
    if (sceneIds.length === 0) return
    const deleted = new Set(sceneIds)
    const pending: string[] = []
    let detached = false
    for (const item of this.items.values()) {
      if (item.reservation && deleted.has(item.reservation.sceneId)) delete item.reservation
      const sceneId = item.request.sceneId
      if (sceneId === undefined || !deleted.has(sceneId)) continue
      if (item.state === 'pending') pending.push(item.id)
      else if (item.state === 'generating') {
        delete item.request.sceneId
        detached = true
      }
    }
    if (pending.length > 0) this.cancel(pending)
    else if (detached) this.emitChanged()
  }

  setDelayMs(ms: number, randomization?: GenerationDelayRandomization): void {
    this.delayMs = normalizeDelayMs(ms)
    if (randomization) this.delayRandomization = normalizeDelayRandomization(randomization)
  }

  status(): Omit<QueueStatus, 'items'> & { items: QueueItem[] } {
    return {
      items: [...this.items.values()].map(queueItemSnapshot),
      running: this.running,
      delayMs: this.delayMs
    }
  }

  /** The status without the requests, small enough to broadcast on every change */
  summary(): QueueStatus {
    return {
      items: [...this.items.values()].map(queueItemSummary),
      running: this.running,
      delayMs: this.delayMs
    }
  }

  private async run(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      let next: QueueItem | undefined
      while ((next = this.nextPending())) {
        next.state = 'generating'
        const controller = new AbortController()
        this.controllers.set(next.id, controller)
        this.emitChanged()
        const context: GenerationContext = {}
        let halt: QueueHalt | undefined
        try {
          next.filePath = await this.generateWithRetry(next, controller, context)
          next.state = 'done'
          this.serviceFailures = 0
          if (context.haltAfter !== undefined) halt = { reason: context.haltAfter, stopped: 0 }
        } catch (e) {
          if (controller.signal.aborted || isAbortError(e)) {
            next.state = 'cancelled'
            // A late successful response is still done; only a confirmed abort restores it.
            this.emit('cancelled', [next])
          } else {
            halt = this.recordFailure(next, e)
          }
        } finally {
          this.controllers.delete(next.id)
          this.setRetrying(next, undefined)
          this.markFinished(next)
        }
        if (halt) {
          const stopped = this.cancelPending()
          const returned = next.state === 'cancelled' ? [next, ...stopped] : stopped
          if (returned.length > 0) this.emit('cancelled', returned)
          this.emit('halted', { ...halt, stopped: stopped.length } satisfies QueueHalt)
        }
        this.emitChanged()
        if (this.nextPending()) {
          await sleep(this.nextDelayMs())
        }
      }
    } finally {
      this.running = false
      this.emitChanged()
    }
  }

  /** Settles a failed item (see failure-policy.ts). Returns why the queue must stop, if it must */
  private recordFailure(item: QueueItem, error: unknown): QueueHalt | undefined {
    const message = error instanceof Error ? error.message : String(error)
    item.error = message
    const kind = classifyFailure(error)
    if (kind === 'halt') {
      // Nothing was generated: back to cancelled, so the scene reservation is restored
      item.state = 'cancelled'
      this.serviceFailures = 0
      return { reason: message, stopped: 0 }
    }
    item.state = 'failed'
    if (kind === 'request') {
      this.serviceFailures = 0
      return undefined
    }
    this.emit('released', [item])
    this.serviceFailures++
    if (this.serviceFailures < MAX_SERVICE_FAILURES_IN_A_ROW || !this.nextPending()) {
      return undefined
    }
    const repeated = this.serviceFailures
    this.serviceFailures = 0
    return { reason: message, stopped: 0, repeated }
  }

  /**
   * 전이성 오류(429/5xx)와 연결 실패면 백오프 후 재시도. 취소는 즉시 중단하고,
   * 재시도 대기 중엔 retrying 플래그로 UI에 알린다 (state는 'generating' 유지).
   * 같은 controller를 재시도 내내 공유하므로 대기 중 취소도 정상 반영된다.
   */
  private async generateWithRetry(
    item: QueueItem,
    controller: AbortController,
    context: GenerationContext
  ): Promise<string> {
    const { signal } = controller
    const budget = new RetryBudget()
    for (;;) {
      try {
        return await this.generate(item.request, item.id, signal, context)
      } catch (e) {
        if (signal.aborted || isAbortError(e)) throw e
        const retry = budget.next(e)
        if (!retry) throw e
        this.setRetrying(item, retry.reason)
        this.emitChanged()
        await abortableSleep(retry.delayMs, signal)
        this.setRetrying(item, undefined)
        if (signal.aborted) throw abortError()
        this.emitChanged()
      }
    }
  }

  private setRetrying(item: QueueItem, reason: QueueItem['retryReason']): void {
    item.retrying = reason !== undefined
    if (reason) item.retryReason = reason
    else delete item.retryReason
  }

  /** Records a finished item and drops old finished items past the limit (no unbounded growth per session) */
  private markFinished(item: QueueItem): void {
    for (const id of this.finished.record(item.id)) this.items.delete(id)
  }

  private nextPending(): QueueItem | undefined {
    for (const item of this.items.values()) {
      if (item.state === 'pending') return item
    }
    return undefined
  }

  private nextDelayMs(): number {
    return randomizedGenerationDelayMs(this.delayMs, this.delayRandomization, this.random)
  }

  private emitChanged(): void {
    this.emit('changed', this.summary())
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 취소 시 즉시 깨어나는 sleep — 백오프 대기 중 사용자가 취소하면 곧바로 반환 */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(t)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function abortError(): Error {
  const e = new Error('Aborted')
  e.name = 'AbortError'
  return e
}

/** By name only: network errors such as "Software caused connection abort" are not a user cancel */
function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError'
}
