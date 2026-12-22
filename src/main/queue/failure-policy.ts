/**
 * What the queue does with a failed generation. The rules follow one question: can the request
 * have reached NovelAI?
 *
 * - It cannot (no connection): wait for the connection and send the same request again.
 * - NovelAI refused it before starting (429/5xx): retry a few times.
 * - It can have (cut off, no answer, broken stream): never resend by itself — the image may
 *   already be charged. The item fails and its scene reservation goes back.
 * - Every further request would end the same way (token, subscription, Anlas, guard, no disk):
 *   stop the queue instead of burning through it. What was waiting goes back to its scenes, or
 *   is held until the user resumes it when it has no scene to go back to.
 *
 * Errors are read by shape (`status`, `delivery`, `haltQueue`, `keepQueue`), so the queue does
 * not depend on the NovelAI client.
 */

/** 재시도 대상 HTTP 상태 — 전이성(rate-limit/서버 일시 오류)만. 4xx 클라이언트 오류는 제외 */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])
/** Token, subscription or Anlas problem: the next request gets the same answer */
const ACCOUNT_STATUS = new Set([401, 402, 403])
/** 전이성 오류 최대 재시도 횟수 (초기 시도 제외) */
const MAX_BUSY_RETRIES = 3
/** Waiting for a connection costs nothing, so it lasts about two minutes before giving up */
const MAX_OFFLINE_RETRIES = 8
/** 백오프 기준·상한 (ms) — 실제 대기는 지수 백오프 + 지터, Retry-After가 더 크면 그걸 따름 */
const RETRY_BASE_MS = 2000
const RETRY_MAX_MS = 20000
/** This many service failures in a row mean the next items would fail too */
export const MAX_SERVICE_FAILURES_IN_A_ROW = 3

export type RetryReason = 'busy' | 'offline'

/**
 * - `halt`: stop the queue, nothing further can succeed
 * - `service`: NovelAI or the connection failed, the request itself was fine
 * - `request`: this request was refused (or something local broke); the next one is unaffected
 */
export type FailureKind = 'halt' | 'service' | 'request'

interface FailureShape {
  status?: unknown
  delivery?: unknown
  haltQueue?: unknown
  keepQueue?: unknown
  retryAfterMs?: unknown
}

function shape(error: unknown): FailureShape {
  return typeof error === 'object' && error !== null ? (error as FailureShape) : {}
}

function retryReason(error: unknown): RetryReason | null {
  const { status, delivery } = shape(error)
  if (delivery === 'unsent') return 'offline'
  return typeof status === 'number' && RETRYABLE_STATUS.has(status) ? 'busy' : null
}

export function classifyFailure(error: unknown): FailureKind {
  const { status, delivery, haltQueue } = shape(error)
  if (haltQueue === true) return 'halt'
  if (typeof status === 'number' && ACCOUNT_STATUS.has(status)) return 'halt'
  // Only reached once the waiting is used up: still no connection
  if (delivery === 'unsent') return 'halt'
  if (delivery === 'unknown' || retryReason(error) !== null) return 'service'
  return 'request'
}

/**
 * Whether a stopped queue can go on later. Not when the user's own Anlas guard refused it: the same
 * requests would be refused again.
 */
export function canResumeAfter(error: unknown): boolean {
  const { haltQueue, keepQueue } = shape(error)
  return haltQueue !== true || keepQueue === true
}

/** Counts one item's retries. Both kinds are counted apart: waiting must not use up the others */
export class RetryBudget {
  private readonly used: Record<RetryReason, number> = { busy: 0, offline: 0 }

  /** How long to wait before the next attempt, or null when this failure is final */
  next(error: unknown): { reason: RetryReason; delayMs: number } | null {
    const reason = retryReason(error)
    if (!reason) return null
    const limit = reason === 'busy' ? MAX_BUSY_RETRIES : MAX_OFFLINE_RETRIES
    if (this.used[reason] >= limit) return null
    return { reason, delayMs: retryDelayMs(error, this.used[reason]++) }
  }
}

/** 재시도 대기 시간 — 지수 백오프 + 지터, 서버가 준 Retry-After가 더 크면 그걸 존중 */
function retryDelayMs(error: unknown, attempt: number): number {
  const backoff = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt)
  const jittered = backoff + backoff * 0.25 * Math.random()
  const { retryAfterMs } = shape(error)
  return Math.max(jittered, typeof retryAfterMs === 'number' ? retryAfterMs : 0)
}
