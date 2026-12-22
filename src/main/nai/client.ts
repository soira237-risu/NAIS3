import JSZip from 'jszip'
import type { GenerationRequest, OpusUsageStatus, SubscriptionInfo } from '../../shared/types'
import { parseSubscriptionResponse, type NaiSubscriptionResponse } from '../../shared/subscription'
import { t } from '../i18n'
import { ENDPOINTS } from './endpoints'
import { buildGenerateImagePayload, type BuildOptions } from './payload'
import {
  NAI_TIMEOUT_MS,
  NaiDeliveryError,
  NaiHttpError,
  naiRequest,
  parseRetryAfterMs
} from './request'
import { readImageStream } from './stream'

export { NaiHttpError, parseSubscriptionResponse }

/**
 * NAI HTTP 클라이언트. 메인 프로세스 전용 (CORS/CSP 무관).
 * 응답 zip 해제·파일 저장은 큐 쪽 책임 — 여기는 순수 API 호출만.
 */

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token.trim()}`,
    'Content-Type': 'application/json',
    // 500 에러 리포트용 상관관계 ID (docs/nai-api-2026-07.md)
    'x-correlation-id': Math.random().toString(36).slice(2, 8)
  }
}

/** 토큰 확인을 기다리는 최대 시간 — 온보딩·계정 설정이 확인하는 동안 조작을 막으므로 끝이 있어야 한다 */
export const VERIFY_TOKEN_TIMEOUT_MS = 15_000

export async function verifyToken(
  token: string,
  timeoutMs = VERIFY_TOKEN_TIMEOUT_MS
): Promise<{ valid: boolean; subscription?: SubscriptionInfo; error?: string }> {
  try {
    // 신호는 본문을 읽는 동안에도 유효해서, 응답이 중간에 멈춰도 시간이 지나면 끝난다
    const res = await fetch(ENDPOINTS.subscription, {
      headers: headers(token),
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (res.status === 401) return { valid: false, error: t('ui.invalidApiToken') }
    if (!res.ok) return { valid: false, error: t('ui.apiErrorValue', res.status) }

    const data = (await res.json()) as NaiSubscriptionResponse
    return {
      valid: true,
      subscription: parseSubscriptionResponse(data)
    }
  } catch {
    // 시간 초과·통신 실패·잘못된 응답은 IPC 예외 대신 평범한 검증 실패로 돌려준다
    return { valid: false, error: t('ui.tokenValidationFailed') }
  }
}

/**
 * 현재 Anlas 잔액(fixed + purchased)과 구독 tier. 실패 시 둘 다 null이고 이유가 failure에 담긴다.
 */
export async function fetchAnlasBalance(
  token: string,
  signal?: AbortSignal
): Promise<{
  anlas: number | null
  tier: SubscriptionInfo['tier'] | null
  usage?: OpusUsageStatus
  expired?: boolean
  /** Why the lookup failed. The guard needs it: "not known right now" is not "not subscribed" */
  failure?: Error
}> {
  try {
    const data = await naiRequest(
      ENDPOINTS.subscription,
      { headers: headers(token) },
      { timeoutMs: NAI_TIMEOUT_MS.subscription, signal, repeatable: true },
      async (res) => {
        if (!res.ok) {
          throw new NaiHttpError(
            t('ui.apiErrorValue', res.status),
            res.status,
            parseRetryAfterMs(res)
          )
        }
        return (await res.json()) as NaiSubscriptionResponse
      }
    )
    const parsed = parseSubscriptionResponse(data)
    return {
      anlas: parsed.anlasFixed + parsed.anlasPurchased,
      tier: parsed.tier,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      ...(parsed.expired ? { expired: true } : {})
    }
  } catch (error) {
    return {
      anlas: null,
      tier: null,
      failure: error instanceof Error ? error : new Error(String(error))
    }
  }
}

/**
 * 스트리밍 생성. 진행 이벤트를 중계하고 최종 PNG를 반환한다.
 * sentPayload는 재현성을 위해 히스토리에 그대로 저장된다.
 */
export async function generateImageStream(
  token: string,
  request: GenerationRequest,
  buildOpts: Omit<BuildOptions, 'stream'> = {},
  onProgress?: (stepIx: number, previewPng?: Buffer) => void,
  signal?: AbortSignal
): Promise<{ png: Buffer; sentPayload: string }> {
  const payload = buildGenerateImagePayload(request, { ...buildOpts, stream: 'msgpack' })
  const sentPayload = JSON.stringify(payload)
  const png = await naiRequest(
    ENDPOINTS.generateImageStream,
    {
      method: 'POST',
      headers: { ...headers(token), Accept: 'application/x-msgpack' },
      body: sentPayload
    },
    { timeoutMs: NAI_TIMEOUT_MS.streamStart, signal },
    async (res, extend) => {
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new NaiHttpError(
          t('ui.generationFailedValueValue', res.status, text.slice(0, 300)),
          res.status,
          parseRetryAfterMs(res)
        )
      }
      if (!res.body) throw new NaiDeliveryError(t('ui.noStreamingResponse'), 'unknown')
      extend(NAI_TIMEOUT_MS.streamIdle)
      return readImageStream(res.body as ReadableStream<Uint8Array>, {
        onProgress,
        signal,
        onData: () => extend(NAI_TIMEOUT_MS.streamIdle)
      })
    }
  )
  return { png, sentPayload }
}

/**
 * 디렉터 툴 (augment-image). bg-removal/lineart/sketch/colorize/emotion/declutter 등.
 * ZIP 응답에서 PNG를 추출한다 (생성과 동일). colorize/emotion만 prompt·defry를 보낸다.
 */
export async function augmentImage(
  token: string,
  opts: {
    method: string
    imageBase64: string
    width: number
    height: number
    prompt?: string
    defry?: number
  }
): Promise<Buffer> {
  const body: Record<string, unknown> = {
    req_type: opts.method,
    image: opts.imageBase64,
    width: opts.width,
    height: opts.height
  }
  if (opts.prompt !== undefined) body.prompt = opts.prompt
  if (opts.defry !== undefined) body.defry = opts.defry

  const zip = await naiRequest(
    ENDPOINTS.augmentImage,
    { method: 'POST', headers: headers(token), body: JSON.stringify(body) },
    { timeoutMs: NAI_TIMEOUT_MS.image },
    async (res) => {
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new NaiHttpError(
          t('ui.directorToolsFailedValueValue', res.status, text.slice(0, 300)),
          res.status,
          parseRetryAfterMs(res)
        )
      }
      return JSZip.loadAsync(await res.arrayBuffer())
    }
  )
  const names = Object.keys(zip.files)
  const entry = names[names.length - 1] // 마지막 엔트리가 결과
  if (!entry) throw new Error(t('ui.noImageInDirectorToolsResponse'))
  return Buffer.from(await zip.file(entry)!.async('nodebuffer'))
}

export { UPSCALE_MODEL, UPSCALE_SCALE } from './upscale-request'
import { upscaleRequest } from './upscale-request'

/** V5 Curated 기반 2x 업스케일. 현재 생성 모델과 무관한 공통 전용 모델을 사용한다. */
export async function upscaleImage(token: string, imageBase64: string): Promise<Buffer> {
  const zip = await naiRequest(
    ENDPOINTS.upscale,
    upscaleRequest(token, imageBase64),
    { timeoutMs: NAI_TIMEOUT_MS.image },
    async (res) => {
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new NaiHttpError(
          t('ui.upscaleFailedValueValue', res.status, text.slice(0, 300)),
          res.status,
          parseRetryAfterMs(res)
        )
      }
      return JSZip.loadAsync(await res.arrayBuffer())
    }
  )
  const entry = Object.keys(zip.files).find((name) => /^image.*\.png$/i.test(name))
  if (!entry) throw new Error(t('ui.noImageInUpscaleResponse'))
  return Buffer.from(await zip.file(entry)!.async('nodebuffer'))
}

/**
 * 비스트리밍 생성 (zip 응답). i2i/인페인트에 사용 — NAIS2 검증.
 * 스트리밍의 최종 프레임은 서버 합성 전 raw라 인페인트 경계가 깨지므로,
 * 이쪽은 서버가 원본과 합성을 끝낸 최종 이미지를 zip으로 준다.
 */
export async function generateImageZip(
  token: string,
  request: GenerationRequest,
  buildOpts: Omit<BuildOptions, 'stream'> = {},
  signal?: AbortSignal
): Promise<{ png: Buffer; sentPayload: string }> {
  const payload = buildGenerateImagePayload(request, buildOpts)
  const sentPayload = JSON.stringify(payload)
  const zip = await naiRequest(
    ENDPOINTS.generateImage,
    { method: 'POST', headers: headers(token), body: sentPayload },
    { timeoutMs: NAI_TIMEOUT_MS.image, signal },
    async (res) => {
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new NaiHttpError(
          t('ui.generationFailedValueValue', res.status, text.slice(0, 300)),
          res.status,
          parseRetryAfterMs(res)
        )
      }
      return JSZip.loadAsync(await res.arrayBuffer())
    }
  )
  const entryName = Object.keys(zip.files)[0]
  if (!entryName) throw new Error(t('ui.noImageInZipResponse'))
  const png = Buffer.from(await zip.file(entryName)!.async('nodebuffer'))
  return { png, sentPayload }
}
