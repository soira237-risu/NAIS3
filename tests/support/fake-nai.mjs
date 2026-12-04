/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Fake NovelAI for the server's generation tests and local checks. Never imported by the app:
// it is preloaded into a server process only (`node --import`, or
// `node scripts/run-server.mjs --preload tests/support/fake-nai.mjs`).
//
// It wraps globalThis.fetch. Requests to https://image.novelai.net are answered here:
//   GET  /user/subscription          an active Opus subscription (Anlas and V5 usage gauge)
//   POST /ai/generate-image-stream   [4-byte big-endian length][msgpack] frames: a few
//                                    `intermediate` previews, then `final` (a real PNG of the
//                                    requested size, coloured by the seed, with NovelAI-style
//                                    tEXt metadata)
//   POST /ai/generate-image          a zip holding that PNG
//   anything else on that host       501
// Requests to any other *.novelai.net host fail like a network error, so nothing ever reaches the
// real service. Every other URL goes to the real fetch untouched.
//
// A control server on 127.0.0.1 lets a test read what the fake received and shape what it answers:
//   GET  /requests          [{ at, method, path, hasAuthorization, token, payload summary, ... }]
//   POST /reset             forget requests, queued failures and config changes
//   POST /fail              { path?, status, count?, retryAfter?, body? } — the next `count`
//                           matching requests answer `status` (path matches by suffix)
//   GET|POST /config        { frames, frameDelayMs, anlasFixed, anlasPurchased, tier, ... }
// `--import` also runs in the server's worker threads (tags, tokenizer). There the fake only
// blocks NovelAI hosts (image.novelai.net included) and opens no control server, so the main
// thread alone answers and records.
//
// Its address is printed as `[fake-nai] control http://127.0.0.1:<port>` and, when
// NAIS_FAKE_NAI_CONTROL_FILE is set, written to that file. NAIS_FAKE_NAI_CONTROL_PORT picks the
// port (default: any free one).
import { writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import { isMainThread } from 'node:worker_threads'
import { deflateSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const { encode: msgpackEncode } = require('@msgpack/msgpack')
const JSZip = require('jszip')

const FAKE_HOST = 'image.novelai.net'
const BLOCKED_DOMAIN = /(^|\.)novelai\.net$/i

const DEFAULT_CONFIG = {
  /** Intermediate frames before `final` ('all' = one per step, as the real service does). */
  frames: 4,
  frameDelayMs: 150,
  tier: 3,
  anlasFixed: 10000,
  anlasPurchased: 500,
  usagePercent: 80,
  usageNegative: false,
  /** Tokens that do not start with this are answered 401. */
  tokenPrefix: 'pst-'
}

let config = { ...DEFAULT_CONFIG }
/** @type {Array<Record<string, unknown>>} */
let requests = []
/** @type {Array<{ path?: string, status: number, count: number, retryAfter?: number, body?: string }>} */
let failures = []

const realFetch = globalThis.fetch.bind(globalThis)

// ---------------------------------------------------------------------------------------------
// PNG

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  data.copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length)
  return out
}

function textChunk(keyword, value) {
  return chunk(
    'tEXt',
    Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(value, 'latin1')])
  )
}

/** Seed → a hue; the image is a two-colour diagonal gradient with a disc, so seeds look different. */
function seedColors(seed) {
  const hue = (Math.abs(Number(seed) || 0) * 137.508) % 360
  const hsl = (h, s, l) => {
    const a = s * Math.min(l, 1 - l)
    const f = (n) => {
      const k = (n + h / 30) % 12
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
    }
    return [f(0), f(8), f(4)]
  }
  return { a: hsl(hue, 0.65, 0.55), b: hsl((hue + 60) % 360, 0.65, 0.3) }
}

/**
 * RGB PNG of width×height. `noise` (0–1) blends 16px blocks of pseudo-random grey over the
 * picture, as a denoising preview would; 0 is the finished image.
 */
export function makePng(width, height, seed, { noise = 0, text = {} } = {}) {
  const { a, b } = seedColors(seed)
  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) / 4
  const row = width * 3 + 1
  const raw = Buffer.alloc(row * height)
  let rand = (Number(seed) >>> 0) ^ 0x9e3779b9
  const blockNoise = new Map()
  const blockValue = (bx, by) => {
    const key = by * 100000 + bx
    let v = blockNoise.get(key)
    if (v === undefined) {
      rand = (Math.imul(rand ^ (rand >>> 15), 0x2c1b3c6d) + key) >>> 0
      v = rand & 0xff
      blockNoise.set(key, v)
    }
    return v
  }
  for (let y = 0; y < height; y++) {
    const base = y * row
    raw[base] = 0 // filter: none
    for (let x = 0; x < width; x++) {
      const t = (x / width + y / height) / 2
      const inDisc = (x - cx) ** 2 + (y - cy) ** 2 < radius ** 2
      let r = inDisc ? 255 - a[0] : a[0] + (b[0] - a[0]) * t
      let g = inDisc ? 255 - a[1] : a[1] + (b[1] - a[1]) * t
      let bl = inDisc ? 255 - a[2] : a[2] + (b[2] - a[2]) * t
      if (noise > 0) {
        const n = blockValue(x >> 4, y >> 4)
        r = r * (1 - noise) + n * noise
        g = g * (1 - noise) + n * noise
        bl = bl * (1 - noise) + n * noise
      }
      const o = base + 1 + x * 3
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = bl
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const texts = Object.entries(text).map(([key, value]) => textChunk(key, value))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...texts,
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const MODEL_NAMES = {
  'nai-diffusion-5-curated': 'NovelAI Diffusion V5 Curated',
  'nai-diffusion-5-full': 'NovelAI Diffusion V5 Full',
  'nai-diffusion-4-5-full': 'NovelAI Diffusion V4.5 Full',
  'nai-diffusion-4-5-curated': 'NovelAI Diffusion V4.5 Curated'
}

/** The finished image, with the tEXt chunks NovelAI writes (Comment = the parameters as JSON). */
function finalImage(payload) {
  const p = payload.parameters ?? {}
  const comment = {
    prompt: payload.input,
    steps: p.steps,
    height: p.height,
    width: p.width,
    scale: p.scale,
    uncond_scale: 0,
    cfg_rescale: p.cfg_rescale ?? 0,
    seed: p.seed,
    n_samples: p.n_samples ?? 1,
    noise_schedule: p.noise_schedule,
    sampler: p.sampler,
    ucPreset: p.ucPreset,
    qualityToggle: p.qualityToggle,
    ...(p.v4_prompt ? { v4_prompt: p.v4_prompt } : {}),
    ...(p.v4_negative_prompt ? { v4_negative_prompt: p.v4_negative_prompt } : {}),
    request_type: 'PromptGenerateRequest',
    signed_hash: 'fake-nai',
    uc: p.negative_prompt ?? ''
  }
  return makePng(p.width, p.height, p.seed, {
    text: {
      Title: 'NovelAI generated image',
      Description: String(payload.input ?? ''),
      Software: 'NovelAI',
      Source: MODEL_NAMES[payload.model] ?? String(payload.model ?? ''),
      'Generation time': '1.0',
      Comment: JSON.stringify(comment)
    }
  })
}

// ---------------------------------------------------------------------------------------------
// Responses

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

function abortError() {
  return new DOMException('This operation was aborted', 'AbortError')
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })
}

function frame(message) {
  const body = msgpackEncode(message)
  const out = new Uint8Array(4 + body.length)
  new DataView(out.buffer).setUint32(0, body.length)
  out.set(body, 4)
  return out
}

function stepIndexes(totalSteps) {
  const steps = Math.max(1, Number(totalSteps) || 1)
  if (config.frames === 'all') return Array.from({ length: steps }, (_, i) => i)
  const count = Math.max(0, Math.min(steps, Number(config.frames) || 0))
  return Array.from({ length: count }, (_, i) => Math.floor(((i + 1) * steps) / (count + 1)))
}

function streamResponse(payload, signal, record) {
  const p = payload.parameters ?? {}
  const steps = stepIndexes(p.steps)
  const { frameDelayMs } = config
  const stream = new ReadableStream({
    async start(controller) {
      const onAbort = () => {
        record.aborted = true
        try {
          controller.error(abortError())
        } catch {
          // already closed
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        for (const [i, stepIx] of steps.entries()) {
          await sleep(frameDelayMs, signal)
          const noise = 1 - (i + 1) / (steps.length + 1)
          const image = makePng(p.width, p.height, p.seed, { noise })
          controller.enqueue(
            frame({
              event_type: 'intermediate',
              samp_ix: 0,
              step_ix: stepIx,
              gen_id: record.id,
              sigma: noise * 10,
              image
            })
          )
          record.framesSent = i + 1
        }
        await sleep(frameDelayMs, signal)
        controller.enqueue(
          frame({ event_type: 'final', samp_ix: 0, gen_id: record.id, image: finalImage(payload) })
        )
        record.completed = true
        controller.close()
      } catch (error) {
        if (error?.name !== 'AbortError') {
          try {
            controller.error(error)
          } catch {
            // already closed
          }
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
    cancel() {
      record.cancelled = true
    }
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-msgpack' } })
}

async function zipResponse(payload, record) {
  await sleep(config.frameDelayMs)
  const zip = new JSZip()
  zip.file('image_0.png', finalImage(payload))
  const body = await zip.generateAsync({ type: 'uint8array' })
  record.completed = true
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-zip-compressed' }
  })
}

function subscription() {
  return {
    tier: config.tier,
    active: true,
    accountType: 0,
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
    perks: { maxPriorityActions: 1000, startPriority: 10, unlimitedImageGeneration: true },
    trainingStepsLeft: {
      fixedTrainingStepsLeft: config.anlasFixed,
      purchasedTrainingSteps: config.anlasPurchased
    },
    usage: {
      percent: config.usagePercent,
      isNegative: config.usageNegative,
      timeUntilNextPercent: 360
    }
  }
}

function summarize(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  const p = payload.parameters ?? {}
  return {
    action: payload.action,
    model: payload.model,
    input: payload.input,
    width: p.width,
    height: p.height,
    seed: p.seed,
    steps: p.steps,
    n_samples: p.n_samples,
    stream: p.stream,
    negative_prompt: p.negative_prompt,
    v4_prompt: p.v4_prompt?.caption?.base_caption,
    hasImage: typeof p.image === 'string'
  }
}

function takeFailure(path) {
  const index = failures.findIndex((f) => !f.path || path.endsWith(f.path))
  if (index < 0) return null
  const failure = failures[index]
  failure.count -= 1
  if (failure.count <= 0) failures.splice(index, 1)
  return failure
}

let nextId = 1

async function answer(request, signal) {
  const url = new URL(request.url)
  const authorization = request.headers.get('authorization')
  const token = authorization?.replace(/^Bearer\s+/i, '') ?? null
  const bodyText = request.method === 'GET' ? '' : await request.text()
  let payload
  try {
    payload = bodyText ? JSON.parse(bodyText) : undefined
  } catch {
    payload = undefined
  }
  const record = {
    id: `fake-${nextId++}`,
    at: new Date().toISOString(),
    method: request.method,
    path: url.pathname,
    hasAuthorization: Boolean(authorization),
    token,
    accept: request.headers.get('accept'),
    bodyBytes: bodyText.length,
    payload: summarize(payload)
  }
  requests.push(record)

  if (!token || !token.startsWith(config.tokenPrefix)) {
    record.status = 401
    return json(401, { statusCode: 401, message: 'Invalid token' })
  }
  const failure = takeFailure(url.pathname)
  if (failure) {
    record.status = failure.status
    record.injected = true
    return json(
      failure.status,
      {
        statusCode: failure.status,
        message: failure.body ?? `fake-nai injected ${failure.status}`
      },
      failure.retryAfter !== undefined ? { 'retry-after': String(failure.retryAfter) } : {}
    )
  }

  if (request.method === 'GET' && url.pathname === '/user/subscription') {
    record.status = 200
    return json(200, subscription())
  }
  if (request.method === 'POST' && url.pathname === '/ai/generate-image-stream') {
    record.status = 200
    return streamResponse(payload, signal, record)
  }
  if (request.method === 'POST' && url.pathname === '/ai/generate-image') {
    record.status = 200
    return zipResponse(payload, record)
  }
  record.status = 501
  return json(501, { statusCode: 501, message: `fake-nai does not implement ${url.pathname}` })
}

function blocked(host) {
  return new TypeError(`fake-nai: blocked a request to ${host} (only ${FAKE_HOST} is faked)`)
}

globalThis.fetch = async function fakeNaiFetch(input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === FAKE_HOST && isMainThread) {
    const request = new Request(input, init)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    if (signal?.aborted) throw abortError()
    return answer(request, signal)
  }
  if (BLOCKED_DOMAIN.test(url.hostname)) throw blocked(url.hostname)
  return realFetch(input, init)
}

// node:http(s) are not used for NovelAI, but nothing may reach it by that path either
for (const module of [http, https]) {
  for (const name of ['request', 'get']) {
    const original = module[name]
    module[name] = function (...args) {
      const first = args[0]
      const host =
        typeof first === 'string' || first instanceof URL
          ? new URL(String(first)).hostname
          : (first?.hostname ?? first?.host ?? '')
      if (BLOCKED_DOMAIN.test(String(host).replace(/:\d+$/, ''))) throw blocked(host)
      return original.apply(this, args)
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Control server

async function readJson(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const text = Buffer.concat(chunks).toString('utf-8')
  return text ? JSON.parse(text) : {}
}

function startControlServer() {
  const control = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://control').pathname
      if (req.method === 'GET' && path === '/requests') return send(200, requests)
      if (req.method === 'POST' && path === '/reset') {
        requests = []
        failures = []
        config = { ...DEFAULT_CONFIG }
        return send(200, { ok: true })
      }
      if (req.method === 'POST' && path === '/fail') {
        const body = await readJson(req)
        const status = Number(body.status)
        if (!Number.isInteger(status) || status < 400)
          return send(400, { error: 'status must be >= 400' })
        failures.push({
          path: body.path,
          status,
          count: Math.max(1, Number(body.count) || 1),
          retryAfter: body.retryAfter,
          body: body.body
        })
        return send(200, { failures })
      }
      if (path === '/config') {
        if (req.method === 'POST') config = { ...config, ...(await readJson(req)) }
        return send(200, config)
      }
      send(404, { error: 'not found' })
    })().catch((error) => send(500, { error: String(error) }))
  })
  control.listen(Number(process.env.NAIS_FAKE_NAI_CONTROL_PORT || 0), '127.0.0.1', () => {
    const address = `http://127.0.0.1:${control.address().port}`
    console.info(`[fake-nai] control ${address}`)
    if (process.env.NAIS_FAKE_NAI_CONTROL_FILE) {
      writeFileSync(process.env.NAIS_FAKE_NAI_CONTROL_FILE, address)
    }
  })
  // The control server alone must not keep a stopping server process alive
  control.unref()
}

if (isMainThread) {
  startControlServer()
  console.info(`[fake-nai] answering ${FAKE_HOST}; other *.novelai.net hosts are blocked`)
}
