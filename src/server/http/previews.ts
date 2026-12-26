import type { IncomingMessage, ServerResponse } from 'node:http'

// Generation previews are pulled, not pushed. NovelAI streams one preview per step (a full-size
// image each); broadcast inline as base64 on the event stream they made every client receive
// every picture in order, so a phone on a slow link fell further behind with each step until the
// queue events it needed waited behind tens of seconds of old pictures and the stream was dropped.
//
// Instead the server keeps only the newest preview, and a stream that asks for it
// (`/api/events?…&previews=pull`) gets the event with a sequence number (`previewSeq`) in place of
// `previewPng`. That client fetches GET /api/preview when it is not already fetching one
// (server-client/server-api.ts), so it gets as many previews as its link carries and its event
// stream stays small. Streams that do not ask get the event exactly as before.

/** `&previews=pull` on /api/events; must match server-client/server-api.ts */
export const PREVIEW_PULL_PARAM = 'previews'
export const PREVIEW_PULL_VALUE = 'pull'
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
   * Keeps the preview of a `generation:progress` payload and returns the payload for streams that
   * pull previews: the same, with `previewSeq` in place of `previewPng`. Other payloads are
   * returned unchanged (the same object).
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
