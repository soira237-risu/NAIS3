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
  QueueHold,
  QueueItem,
  QueueItemSummary,
  QueueStatus,
  SceneReservation
} from '../../shared/types'
import {
  canResumeAfter,
  classifyFailure,
  MAX_SERVICE_FAILURES_IN_A_ROW,
  RetryBudget
} from './failure-policy'
import type { QueueStore } from './queue-store'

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

/** Why the queue stops, and whether what is left can be resumed */
interface Stop {
  halt: Omit<QueueHalt, 'stopped' | 'held'>
  resumable: boolean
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
  /** Kept while an item can still be sent again, so it uses the wildcard line it already drew */
  private contexts = new WeakMap<QueueItem, GenerationContext>()
  /** Failed items that cannot be retried here: their reservation went back, or their scene is gone */
  private settled = new WeakSet<QueueItem>()
  private hold: QueueHold | undefined
  private store: QueueStore | null = null
  private running = false
  /** The process is about to end, but the server still waits for the current image: start nothing new */
  private draining = false
  /** Items in a row that failed because of NovelAI or the connection */
  private serviceFailures = 0
  /** 일시정지 — 지금 생성 중인 장은 끝까지 두고, 다음 장을 시작하지 않는다 */
  private paused = false
  /** 앱 종료 중 — 다시 시작하지 않고 새 예약도 받지 않는다 */
  private closed = false
  /** 다음 장을 시작해도 되는 시각 (생성 간격). 일시정지 후 재개해도 간격을 지킨다 */
  private readyAt = 0
  /** 일시정지·종료 시 즉시 깨울 대기들 (장 사이 간격, 재시도 백오프) */
  private pauseWakers = new Set<() => void>()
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
    this.assertOpen()
    const added: QueueItem[] = []
    for (let i = 0; i < count; i++) {
      // 배치는 장마다 시드+i — 같은 시드 N장(동일 그림 N장) 방지, 시드 고정 시에도 각 장 재현 가능
      const seededRequest =
        i === 0 ? request : { ...request, seed: (request.seed + i) % 4294967296 }
      const req = applyRandomCharacterPrompt(seededRequest, randomCharacterPrompts)
      // Each item owns its request object so detachDeletedScenes can edit one item in place.
      const item: QueueItem = { id: randomUUID(), state: 'pending', request: { ...req } }
      this.items.set(item.id, item)
      added.push(item)
    }
    this.store?.save(added)
    this.emitChanged()
    void this.run()
    return added.map((item) => item.id)
  }

  /** Publish a batch only after its synchronous reservation commit succeeds. */
  enqueueRequests(
    requests: GenerationRequest[],
    commit: () => void,
    reservations?: SceneReservation[]
  ): string[] {
    // 커밋(씬 예약 차감) 전에 막아야 종료 중에 예약이 사라지지 않는다
    this.assertOpen()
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
      this.store?.save(entries)
      this.emitChanged()
      void this.run()
    }
    return entries.map((item) => item.id)
  }

  cancel(ids: string[]): void {
    const cancelled: QueueItem[] = []
    for (const id of ids) {
      const item = this.items.get(id)
      if (item && isWaiting(item)) {
        item.state = 'cancelled'
        cancelled.push(item)
      } else if (item && item.state === 'generating') {
        this.controllers.get(id)?.abort()
      }
    }
    this.markFinished(cancelled)
    if (cancelled.length > 0) this.emit('cancelled', cancelled)
    this.emitChanged()
  }

  /**
   * 일시정지/재개. 일시정지는 지금 생성 중인 장을 끊지 않는다 (이미 보낸 요청은 Anlas가 든다).
   * 다음 장부터 시작하지 않고, 재시도 백오프 중인 장은 실패한 요청이라 대기열로 되돌린다.
   * 대기·생성 중인 항목이 없으면 일시정지할 것이 없으므로 무시한다.
   */
  setPaused(paused: boolean): void {
    if (this.closed || this.draining || paused === this.paused) return
    if (paused) {
      if (!this.hasActive()) return
      this.paused = true
      this.wakePaused()
      this.emitChanged()
      return
    }
    this.paused = false
    this.continue()
  }

  /**
   * 앱 종료 직전 (before-quit). 저장되는 큐는 다음 실행에서 보류로 돌아오므로 새로 시작하지만 않는다.
   * 저장할 수 없는 큐는 재시작하면 사라지므로, 씬 예약을 들고 있는 항목은 'cancelled'로 내보내
   * 예약을 씬에 돌려준다. 생성 중인 장도 저장되지 못하고 끝나니 예약을 돌려주고 요청을 끊는다 —
   * 늦게 끝난 요청이 같은 예약을 두 번 돌려주지 않게 항목에서는 예약을 떼어 낸다.
   * 여러 번 불려도 한 번만 동작한다.
   */
  shutdown(): void {
    if (this.closed) return
    this.closed = true
    this.wakePaused()
    if (this.store) return
    const stopped = this.cancelWaiting()
    const inFlight: QueueItem[] = []
    for (const item of this.items.values()) {
      if (item.state !== 'generating') continue
      if (item.reservation) {
        inFlight.push({ ...item })
        delete item.reservation
      }
      this.controllers.get(item.id)?.abort()
    }
    if (stopped.length + inFlight.length > 0) this.emit('cancelled', [...inFlight, ...stopped])
    this.emitChanged()
  }

  private cancelWaiting(): QueueItem[] {
    const cancelled = [...this.items.values()].filter(isWaiting)
    for (const item of cancelled) item.state = 'cancelled'
    this.markFinished(cancelled)
    return cancelled
  }

  /**
   * Saves the queue in `store` from now on and puts back what the last run left there. Nothing is
   * sent before the user resumes it. An item that was being generated may have reached NovelAI, so
   * it fails with `interrupted` instead of waiting, and its scene reservation goes back.
   */
  restore(store: QueueStore, saved: readonly QueueItem[], interrupted: string): void {
    this.store = store
    if (saved.length === 0) return
    const released: QueueItem[] = []
    const unseen: QueueItem[] = []
    for (const item of saved) {
      this.items.set(item.id, item)
      if (item.state !== 'generating') {
        item.state = 'held'
        continue
      }
      item.state = 'failed'
      item.error = interrupted
      ;(item.reservation ? released : unseen).push(item)
    }
    this.hold = { cause: 'restart' }
    this.release(released)
    this.markFinished(released)
    // These stay saved until they are retried or dismissed: nothing else remembers them
    this.store.remove(this.recordFinished(unseen))
    this.emitChanged()
  }

  /** Sends the held items */
  resume(): void {
    const items = [...this.items.values()].filter((item) => item.state === 'held')
    if (items.length === 0) return
    for (const item of items) item.state = 'pending'
    // "Continue" also ends a pause, or nothing would visibly happen
    this.paused = false
    this.store?.setState(
      items.map((item) => item.id),
      'pending'
    )
    this.continue()
  }

  /** Queues failed items again, at the end */
  retry(ids: readonly string[]): void {
    const items = this.failed(ids).filter((item) => this.canRetry(item))
    if (items.length === 0) return
    this.discard(items)
    for (const item of items) {
      item.state = 'pending'
      delete item.error
      this.items.set(item.id, item)
    }
    this.store?.save(items)
    this.continue()
  }

  /** Removes failed items the user has seen */
  dismiss(ids: readonly string[]): void {
    const items = this.failed(ids)
    if (items.length === 0) return
    this.discard(items)
    this.emitChanged()
  }

  /** Forgets everything without giving reservations back: the workspace was replaced */
  forget(): void {
    this.discard([...this.items.values()])
    this.emitChanged()
  }

  /**
   * Before the process ends: starts nothing new and waits for the image being made, which is
   * already paid. The rest is saved and held after the restart.
   */
  drain(timeoutMs: number): Promise<void> {
    this.draining = true
    this.wakePaused()
    const sending = (): boolean =>
      [...this.items.values()].some((item) => item.state === 'generating' && !item.retrying)
    if (!sending()) return Promise.resolve()
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        this.off('changed', check)
        resolve()
      }
      const check = (): void => {
        if (!sending()) finish()
      }
      const timer = setTimeout(finish, timeoutMs)
      this.on('changed', check)
    })
  }

  private failed(ids: readonly string[]): QueueItem[] {
    return ids.flatMap((id) => {
      const item = this.items.get(id)
      return item?.state === 'failed' ? [item] : []
    })
  }

  private canRetry(item: QueueItem): boolean {
    return item.state === 'failed' && !this.settled.has(item)
  }

  private discard(items: readonly QueueItem[]): void {
    const ids = items.map((item) => item.id)
    for (const id of ids) this.items.delete(id)
    this.finished.forget(ids)
    this.store?.remove(ids)
  }

  /** The user asked to go on: earlier failures no longer count */
  private continue(): void {
    this.serviceFailures = 0
    this.emitChanged()
    void this.run()
  }

  /** Gives the scene reservations back */
  private release(items: QueueItem[]): void {
    for (const item of items) if (item.reservation) this.settled.add(item)
    if (items.length > 0) this.emit('released', items)
  }

  /**
   * Takes everything out of the line. Items with a scene reservation are cancelled, which gives it
   * back; the others are held, because nothing else remembers them.
   */
  private stop(current: QueueItem, { halt, resumable }: Stop): void {
    const cancelled: QueueItem[] = []
    const held: QueueItem[] = []
    for (const item of this.items.values()) {
      if (item.state !== 'pending') continue
      const keep = resumable && !item.reservation
      item.state = keep ? 'held' : 'cancelled'
      ;(keep ? held : cancelled).push(item)
    }
    const stopped = cancelled.length
    this.store?.setState(
      held.map((item) => item.id),
      'held'
    )
    this.markFinished(cancelled)
    if (current.state === 'cancelled') cancelled.unshift(current)
    if (current.state === 'held') held.unshift(current)
    if (held.length > 0) this.hold = { cause: 'halt', reason: halt.reason }
    if (cancelled.length > 0) this.emit('cancelled', cancelled)
    this.emit('halted', {
      ...halt,
      stopped,
      ...(held.length > 0 ? { held: held.length } : {})
    } satisfies QueueHalt)
  }

  /**
   * Called after scenes are deleted or replaced (single/bulk/preset delete, backup restore).
   * SQLite may reuse the numeric IDs, so nothing in the queue may keep pointing at them:
   * - reservations are dropped (there is no scene to give them back to),
   * - waiting items are cancelled through the normal cancel path (no Anlas spent),
   * - failed items cannot be retried any more,
   * - in-flight items lose their sceneId, so the paid image is saved to plain history.
   *   The generator reads `request.sceneId` from the item-owned request at save time.
   * Idempotent: calling it again for the same IDs changes nothing.
   */
  detachDeletedScenes(sceneIds: readonly number[]): void {
    if (sceneIds.length === 0) return
    const deleted = new Set(sceneIds)
    const waiting: string[] = []
    let detached = false
    for (const item of this.items.values()) {
      if (item.reservation && deleted.has(item.reservation.sceneId)) delete item.reservation
      const sceneId = item.request.sceneId
      if (sceneId === undefined || !deleted.has(sceneId)) continue
      if (isWaiting(item)) waiting.push(item.id)
      else if (item.state === 'generating') {
        delete item.request.sceneId
        this.store?.save([item])
        detached = true
      } else if (this.canRetry(item)) {
        this.settled.add(item)
        detached = true
      }
    }
    if (waiting.length > 0) this.cancel(waiting)
    else if (detached) this.emitChanged()
  }

  setDelayMs(ms: number, randomization?: GenerationDelayRandomization): void {
    this.delayMs = normalizeDelayMs(ms)
    if (randomization) this.delayRandomization = normalizeDelayRandomization(randomization)
  }

  status(): Omit<QueueStatus, 'items'> & { items: QueueItem[] } {
    return { items: [...this.items.values()].map(queueItemSnapshot), ...this.overview() }
  }

  /** The status without the requests, small enough to broadcast on every change */
  summary(): QueueStatus {
    const summarize = (item: QueueItem): QueueItemSummary =>
      this.canRetry(item) ? { ...queueItemSummary(item), retryable: true } : queueItemSummary(item)
    return { items: [...this.items.values()].map(summarize), ...this.overview() }
  }

  private overview(): Omit<QueueStatus, 'items'> {
    const { running, paused, delayMs, hold } = this
    const holding = hold && [...this.items.values()].some((item) => item.state === 'held')
    return { running, paused, delayMs, ...(holding ? { hold } : {}) }
  }

  private async run(): Promise<void> {
    if (this.running || this.suspended()) return
    this.running = true
    try {
      let next: QueueItem | undefined
      while ((next = this.nextPending())) {
        // 생성 간격 — 일시정지하면 곧바로 깨어나 루프를 끝내고, 재개하면 남은 간격만 기다린다
        const wait = this.readyAt - Date.now()
        if (wait > 0) {
          await this.sleepUnlessSuspended(wait)
          continue
        }
        next.state = 'generating'
        const controller = new AbortController()
        this.controllers.set(next.id, controller)
        this.store?.setState([next.id], 'generating')
        this.emitChanged()
        const context = this.contexts.get(next) ?? {}
        this.contexts.set(next, context)
        let stop: Stop | undefined
        let requeued = false
        try {
          next.filePath = await this.generateWithRetry(next, controller, context)
          next.state = 'done'
          this.serviceFailures = 0
          if (context.haltAfter !== undefined) {
            stop = { halt: { reason: context.haltAfter }, resumable: true }
          }
        } catch (e) {
          if (e instanceof PausedRetry && !controller.signal.aborted) {
            // 실패한 요청을 재시도하기 전에 일시정지됐다 — 제자리(대기열 맨 앞)에서 다시 기다린다
            next.state = 'pending'
            requeued = true
          } else if (controller.signal.aborted || isAbortError(e)) {
            next.state = 'cancelled'
            // A late successful response is still done; only a confirmed abort restores it.
            this.emit('cancelled', [next])
          } else {
            stop = this.recordFailure(next, e)
          }
        } finally {
          this.controllers.delete(next.id)
          this.setRetrying(next, undefined)
          if (requeued) this.store?.setState([next.id], 'pending')
          else if (isWaiting(next)) this.store?.setState([next.id], 'held')
          else this.markFinished([next])
        }
        if (stop) this.stop(next, stop)
        // 되돌린 장도 재개 직후 바로 다시 보내지 않게 간격을 둔다 (방금 429/5xx를 받은 요청)
        if (this.hasPending()) this.readyAt = Date.now() + this.nextDelayMs()
        this.emitChanged()
      }
    } finally {
      this.running = false
      this.emitChanged()
    }
  }

  /** Settles a failed item (see failure-policy.ts). Returns why the queue must stop, if it must */
  private recordFailure(item: QueueItem, error: unknown): Stop | undefined {
    const message = error instanceof Error ? error.message : String(error)
    const kind = classifyFailure(error)
    if (kind === 'halt') {
      // Nothing was generated: held for later, or cancelled so the scene reservation is restored
      const resumable = canResumeAfter(error)
      if (resumable && !item.reservation) item.state = 'held'
      else {
        item.state = 'cancelled'
        item.error = message
      }
      this.serviceFailures = 0
      return { halt: { reason: message }, resumable }
    }
    item.state = 'failed'
    item.error = message
    if (kind === 'request') {
      this.serviceFailures = 0
      return undefined
    }
    this.release([item])
    this.serviceFailures++
    if (this.serviceFailures < MAX_SERVICE_FAILURES_IN_A_ROW || !this.nextPending()) {
      return undefined
    }
    const repeated = this.serviceFailures
    this.serviceFailures = 0
    return { halt: { reason: message, repeated }, resumable: true }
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
        if (this.suspended()) throw new PausedRetry()
        this.setRetrying(item, retry.reason)
        // Nothing is at NovelAI during the wait, so a restart may send this item again
        this.store?.setState([item.id], 'pending')
        this.emitChanged()
        await this.sleepUnlessSuspended(retry.delayMs, signal)
        this.setRetrying(item, undefined)
        if (signal.aborted) throw abortError()
        if (this.suspended()) throw new PausedRetry()
        this.store?.setState([item.id], 'generating')
        this.emitChanged()
      }
    }
  }

  private setRetrying(item: QueueItem, reason: QueueItem['retryReason']): void {
    item.retrying = reason !== undefined
    if (reason) item.retryReason = reason
    else delete item.retryReason
  }

  /** Records finished items and drops old finished items past the limit (no unbounded growth per session) */
  private markFinished(items: readonly QueueItem[]): void {
    const dropped = this.recordFinished(items)
    this.store?.remove([...items.map((item) => item.id), ...dropped])
  }

  private recordFinished(items: readonly QueueItem[]): string[] {
    const dropped = items.flatMap((item) => this.finished.record(item.id))
    for (const id of dropped) this.items.delete(id)
    return dropped
  }

  /** 다음에 시작할 항목 — 일시정지·종료 중이면 없다 */
  private nextPending(): QueueItem | undefined {
    if (this.suspended()) return undefined
    return this.firstPending()
  }

  /** 일시정지·종료 중 — 새로 보내지 않는다 */
  private suspended(): boolean {
    return this.paused || this.closed || this.draining
  }

  private firstPending(): QueueItem | undefined {
    for (const item of this.items.values()) {
      if (item.state === 'pending') return item
    }
    return undefined
  }

  private hasPending(): boolean {
    return this.firstPending() !== undefined
  }

  private hasActive(): boolean {
    for (const item of this.items.values()) {
      if (item.state === 'pending' || item.state === 'generating') return true
    }
    return false
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Generation queue is shutting down')
  }

  /** ms 동안 기다린다. 일시정지·종료되거나 signal이 끊기면 곧바로 깨어난다 */
  private sleepUnlessSuspended(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (this.suspended() || signal?.aborted) return resolve()
      const done = (): void => {
        clearTimeout(timer)
        this.pauseWakers.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.pauseWakers.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  private wakePaused(): void {
    for (const wake of [...this.pauseWakers]) wake()
  }

  private nextDelayMs(): number {
    return randomizedGenerationDelayMs(this.delayMs, this.delayRandomization, this.random)
  }

  private emitChanged(): void {
    // 남은 일이 없으면 일시정지도 풀린다 — 다음 생성 버튼이 조용히 멈춰 있지 않게
    if (this.paused && !this.hasActive()) this.paused = false
    this.emit('changed', this.summary())
  }
}

/** Not sent yet, so it can be cancelled for free */
function isWaiting(item: QueueItem): boolean {
  return item.state === 'pending' || item.state === 'held'
}

/** 재시도 전에 일시정지됨 — 항목을 실패가 아닌 대기로 되돌리라는 큐 내부 신호 */
class PausedRetry extends Error {}

function abortError(): Error {
  const e = new Error('Aborted')
  e.name = 'AbortError'
  return e
}

/** By name only: network errors such as "Software caused connection abort" are not a user cancel */
function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError'
}
