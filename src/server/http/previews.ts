import type { IncomingMessage, ServerResponse } from 'node:http'

// Generation previews are pulled, not pushed. NovelAI streams one preview per step (a full-size
// image each); broadcast inline as base64 on the event stream they made every client receive
// every picture in order, so a phone on a slow link fell further behind with each step until the
// queue events it needed waited behind tens of seconds of old pictures and the stream was dropped.
//
// Instead the server keeps only the newest preview and the event carries a sequence number
// (`previewSeq`) in place of `previewPng`. The client fetches GET /api/preview when it is not
// already fetching one (server-client/server-api.ts), so each client gets as many previews as its
// link carries and the event stream stays small.

export const PREVIEW_PATH = '/api/preview'
export const PREVIEW_SEQ_HEADER = 'x-nais-preview-seq'
export const PREVIEW_ID_HEADER = 'x-nais-preview-id'

type ProgressPayload = {
  id?: unknown
  stepIx?: unknown
  totalSteps?: unknown
  previewPng?: unknown
}

export class LatestPreview {
  private seq = 0
  private latest: { seq: number; id: string; bytes: Buffer } | null = null

  /**
   * Keeps the preview of a `generation:progress` payload and returns the payload to broadcast:
   * the same, with `previewSeq` in place of `previewPng`. Other payloads are returned unchanged.
   */
  take(payload: unknown): unknown {
    const progress = payload as ProgressPayload | null
    if (!progress || typeof progress.previewPng !== 'string' || typeof progress.id !== 'string') {
      return payload
    }
    const { previewPng, ...rest } = progress
    this.latest = { seq: ++this.seq, id: progress.id, bytes: Buffer.from(previewPng, 'base64') }
    return { ...rest, previewSeq: this.latest.seq }
  }

  /** Forgets the preview (the generation it belongs to ended). */
  clear(): void {
    this.latest = null
  }

  serve(req: IncomingMessage, res: ServerResponse): void {
    const latest = this.latest
    if (!latest) {
      res.writeHead(404, { 'cache-control': 'no-store', 'content-length': '0' }).end()
      return
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(latest.bytes.length),
      'cache-control': 'no-store',
      [PREVIEW_SEQ_HEADER]: String(latest.seq),
      [PREVIEW_ID_HEADER]: latest.id
    })
    if (req.method === 'HEAD') res.end()
    else res.end(latest.bytes)
  }
}
