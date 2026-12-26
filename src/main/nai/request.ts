import { t } from '../i18n'

/**
 * Every NovelAI request goes through here: it gets a time limit, follows the user's cancel, and
 * a failure says whether the request can have reached NovelAI. The queue needs that last part —
 * resending a request that did arrive can charge the same image twice.
 */

/**
 * Time limits (ms). undici's own limits are 300 s for the headers and 300 s between chunks, so one
 * dead connection used to hold the queue for minutes. These stay well above a slow generation.
 */
export const NAI_TIMEOUT_MS = {
  subscription: 10_000,
  /** Until the stream answers. A busy NovelAI holds the request before the first byte */
  streamStart: 180_000,
  /** Between two stream frames */
  streamIdle: 90_000,
  /** Whole request for the endpoints that answer once, when the image is finished */
  image: 240_000,
  vibe: 120_000
} as const

/** Whether a failed request can have reached NovelAI. `unsent` is safe to repeat, `unknown` is not */
export type NaiDelivery = 'unsent' | 'unknown'

/**
 * NAI가 non-OK 응답을 준 경우. status를 담아 큐가 재시도 여부를 판단하게 한다
 * (429/5xx = 전이성 → 재시도, 4xx = 영구 → 실패). status는 응답 헤더 도착 시점이라
 * 여기서 throw되면 생성이 서버에서 시작되지 않았음이 보장된다 (재시도해도 이중 과금 없음).
 */
export class NaiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(message)
    this.name = 'NaiHttpError'
  }
}

/** Retry-After 헤더(초 또는 HTTP-date) → ms. 없으면 undefined */
export function parseRetryAfterMs(res: Response): number | undefined {
  const h = res.headers.get('retry-after')
  if (!h) return undefined
  const secs = Number(h)
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
  const at = Date.parse(h)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

/**
 * Throws the NaiHttpError for a non-OK response. `message` gets the status and the start of the
 * response body (up to `bodyLimit` characters; an unreadable body counts as empty)
 */
export async function throwNaiHttpError(
  res: Response,
  message: (status: number, body: string) => string,
  bodyLimit = 300
): Promise<never> {
  const text = await res.text().catch(() => '')
  throw new NaiHttpError(
    message(res.status, text.slice(0, bodyLimit)),
    res.status,
    parseRetryAfterMs(res)
  )
}

/** The request failed without a usable answer (no connection, cut off, too slow, broken stream) */
export class NaiDeliveryError extends Error {
  constructor(
    message: string,
    readonly delivery: NaiDelivery,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'NaiDeliveryError'
  }
}

/** Failures while still connecting, by their error code */
const UNSENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT'
])
/** The certificate is checked before the request is written */
const CERTIFICATE_CODE = /^(CERT_|ERR_TLS_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/

interface ErrorDetail {
  code?: unknown
  syscall?: unknown
  message?: unknown
  cause?: unknown
  errors?: unknown
}

function isUnsentDetail({ code, syscall, message }: ErrorDetail): boolean {
  if (typeof code === 'string' && (UNSENT_CODES.has(code) || CERTIFICATE_CODE.test(code))) {
    return true
  }
  // ETIMEDOUT and ECONNRESET also happen on an open connection; only these forms come before it
  if (syscall === 'connect') return true
  return typeof message === 'string' && message.includes('before secure TLS connection')
}

/** True when a fetch failure happened before the request was written to the connection */
export function isUnsentRequestError(error: unknown): boolean {
  let current = error
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const detail = current as ErrorDetail
    if (isUnsentDetail(detail)) return true
    // Happy Eyeballs reports one error per address
    if (Array.isArray(detail.errors) && detail.errors.length > 0) {
      return detail.errors.every((entry) => isUnsentRequestError(entry))
    }
    current = detail.cause
  }
  return false
}

/** undici reports a body that was cut off as TypeError('terminated') with the socket error as cause */
function isCutOffBody(error: unknown): boolean {
  return error instanceof TypeError && (error.message === 'terminated' || error.cause !== undefined)
}

export interface NaiRequestOptions {
  timeoutMs: number
  /** The user's cancel */
  signal?: AbortSignal
  /** Read-only lookups can always be repeated, whatever the failure was */
  repeatable?: boolean
}

/**
 * Sends one request and reads its answer with `read`. The time limit covers both; `read` may give
 * itself a new limit with `extend` (a stream does so for every chunk).
 */
export async function naiRequest<T>(
  url: string,
  init: RequestInit,
  { timeoutMs, signal, repeatable = false }: NaiRequestOptions,
  read: (response: Response, extend: (ms: number) => void) => Promise<T>
): Promise<T> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  let answered = false
  const extend = (ms: number): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, ms)
  }
  const cancel = (): void => controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  extend(timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    answered = true
    return await read(response, extend)
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const unsent = repeatable || (!answered && !timedOut && isUnsentRequestError(error))
    if (timedOut) {
      throw unsent
        ? new NaiDeliveryError(t('ui.naiUnreachable'), 'unsent', { cause: error })
        : new NaiDeliveryError(t('ui.naiTimedOut'), 'unknown', { cause: error })
    }
    if (error instanceof NaiHttpError || error instanceof NaiDeliveryError) throw error
    if (answered && !repeatable && !isCutOffBody(error)) throw error
    throw unsent
      ? new NaiDeliveryError(t('ui.naiUnreachable'), 'unsent', { cause: error })
      : new NaiDeliveryError(t('ui.naiConnectionLost'), 'unknown', { cause: error })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}
