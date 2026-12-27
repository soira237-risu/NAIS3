import { decode as msgpackDecode } from '@msgpack/msgpack'
import { t } from '../i18n'
import { NaiDeliveryError } from './request'

/**
 * generate-image-stream 응답 파서.
 * 포맷: [4바이트 길이(빅엔디언)][msgpack 메시지] 반복.
 * 이벤트: intermediate(step_ix, image) → 진행 미리보기, final(image) → 완성본.
 * (NAIS2 novelai-api.ts의 검증된 파싱 로직을 Node 환경으로 이식)
 */
export interface StreamHandlers {
  onProgress?: (stepIx: number, previewPng?: Buffer) => void
  signal?: AbortSignal
  /** Called for every chunk received, so the caller can tell a slow stream from a dead one */
  onData?: () => void
}

/**
 * Received bytes that have not been parsed yet. Chunks are kept as they came and each message is
 * copied out once, so a message of several MB that arrives in thousands of small chunks costs one
 * copy instead of one copy of everything buffered so far per chunk.
 */
class ChunkQueue {
  private chunks: Uint8Array[] = []
  /** Bytes of chunks[0] already taken */
  private offset = 0
  length = 0

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return
    this.chunks.push(chunk)
    this.length += chunk.length
  }

  /** Big-endian int32 at the start, without taking it. Needs length >= 4 */
  peekInt32(): number {
    let value = 0
    let chunk = 0
    let at = this.offset
    for (let i = 0; i < 4; i++) {
      while (at >= this.chunks[chunk].length) {
        chunk++
        at = 0
      }
      value = (value << 8) | this.chunks[chunk][at++]
    }
    return value
  }

  /** Takes the first n bytes (n <= length) */
  take(n: number): Uint8Array {
    const first = this.chunks[0]
    if (first.length - this.offset >= n) {
      // The whole range is in one chunk: no copy
      const out = first.subarray(this.offset, this.offset + n)
      this.offset += n
      this.length -= n
      if (this.offset === first.length) {
        this.chunks.shift()
        this.offset = 0
      }
      return out
    }
    const out = new Uint8Array(n)
    let filled = 0
    while (filled < n) {
      const chunk = this.chunks[0]
      const count = Math.min(chunk.length - this.offset, n - filled)
      out.set(chunk.subarray(this.offset, this.offset + count), filled)
      filled += count
      this.offset += count
      if (this.offset === chunk.length) {
        this.chunks.shift()
        this.offset = 0
      }
    }
    this.length -= n
    return out
  }
}

export async function readImageStream(
  body: ReadableStream<Uint8Array>,
  handlers: StreamHandlers = {}
): Promise<Buffer> {
  const reader = body.getReader()
  const buffer = new ChunkQueue()
  let finalImage: Buffer | null = null
  let apiError: string | null = null

  try {
    while (true) {
      if (handlers.signal?.aborted) {
        await reader.cancel()
        throw new DOMException('Aborted', 'AbortError')
      }
      const { done, value } = await reader.read()
      if (value) {
        handlers.onData?.()
        buffer.push(value)

        while (buffer.length >= 4) {
          const length = buffer.peekInt32()
          if (length <= 0 || length > 50_000_000) {
            throw new NaiDeliveryError(t('ui.invalidStreamMessageLengthValue', length), 'unknown')
          }
          if (buffer.length < 4 + length) break

          buffer.take(4)
          const message = buffer.take(length)

          const decoded = msgpackDecode(message) as Record<string, unknown>
          const eventType = decoded.event_type ?? decoded.event

          if (decoded.error || decoded.message) {
            apiError = String(decoded.error ?? decoded.message)
            await reader.cancel()
            throw new NaiDeliveryError(t('ui.naiStreamErrorValue', apiError), 'unknown')
          }

          const image = decoded.image
          if (eventType === 'intermediate' && typeof decoded.step_ix === 'number') {
            handlers.onProgress?.(
              decoded.step_ix,
              image instanceof Uint8Array ? Buffer.from(image) : undefined
            )
          } else if (eventType === 'final' && image instanceof Uint8Array) {
            finalImage = Buffer.from(image)
          }
        }
      }
      if (done) break
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // 이미 해제됨
    }
  }

  if (!finalImage) {
    throw new NaiDeliveryError(apiError ?? t('ui.noFinalImageReceivedFromStream'), 'unknown')
  }
  return finalImage
}
