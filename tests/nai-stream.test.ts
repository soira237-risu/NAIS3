import { encode } from '@msgpack/msgpack'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/i18n', () => ({
  t: (key: string, ...values: unknown[]) => [key, ...values].join(' ')
}))

import { readImageStream } from '../src/main/nai/stream'
import { NaiDeliveryError } from '../src/main/nai/request'

function frame(message: unknown): Uint8Array {
  const body = encode(message)
  const out = new Uint8Array(4 + body.length)
  new DataView(out.buffer).setUint32(0, body.length)
  out.set(body, 4)
  return out
}

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Delivers the bytes in chunks of the given sizes (cycled), like a socket would */
function body(bytes: Uint8Array, sizes: number[]): ReadableStream<Uint8Array> {
  let offset = 0
  let index = 0
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      const size = sizes[index++ % sizes.length]
      controller.enqueue(bytes.slice(offset, offset + size))
      offset += size
    }
  })
}

function bytesOf(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff
  return out
}

const previews = [bytesOf(700, 1), bytesOf(5, 2), bytesOf(3000, 3)]
const finalImage = bytesOf(20_000, 4)
const stream = join([
  ...previews.map((image, step) => frame({ event_type: 'intermediate', step_ix: step, image })),
  // a step without a picture, and the older `event` name
  frame({ event: 'intermediate', step_ix: 3 }),
  frame({ event_type: 'final', image: finalImage })
])

describe('readImageStream', () => {
  it.each([
    ['one chunk', [stream.length]],
    ['1-byte chunks', [1]],
    ['3-byte chunks (length prefixes split)', [3]],
    ['uneven chunks', [2, 4093, 7, 1, 16384]],
    ['TLS-record chunks', [16384]]
  ])('reads every frame whatever the chunking: %s', async (_name, sizes) => {
    const seen: { step: number; preview?: Buffer }[] = []
    const onData = vi.fn()
    const png = await readImageStream(body(stream, sizes), {
      onProgress: (step, preview) => seen.push({ step, preview }),
      onData
    })
    expect(Buffer.compare(png, Buffer.from(finalImage))).toBe(0)
    expect(seen.map((entry) => entry.step)).toEqual([0, 1, 2, 3])
    previews.forEach((image, step) => {
      expect(Buffer.compare(seen[step].preview!, Buffer.from(image))).toBe(0)
    })
    expect(seen[3].preview).toBeUndefined()
    expect(onData).toHaveBeenCalled()
  })

  it('reports an error message from the stream', async () => {
    const bytes = join([
      frame({ event_type: 'intermediate', step_ix: 0 }),
      frame({ error: 'boom' })
    ])
    const error = await readImageStream(body(bytes, [5])).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(NaiDeliveryError)
    expect(String((error as Error).message)).toContain('boom')
  })

  it('rejects an impossible frame length', async () => {
    const bad = new Uint8Array([0xff, 0xff, 0xff, 0xff, 1, 2, 3])
    await expect(readImageStream(body(bad, [2]))).rejects.toThrow(
      'ui.invalidStreamMessageLengthValue -1'
    )
    const big = new Uint8Array([0x7f, 0, 0, 0, 1])
    await expect(readImageStream(body(big, [1]))).rejects.toThrow(
      `ui.invalidStreamMessageLengthValue ${0x7f000000}`
    )
  })

  it('fails without a final image, also when the stream ends inside a frame', async () => {
    const cut = stream.slice(0, stream.length - 10)
    await expect(readImageStream(body(cut, [4096]))).rejects.toBeInstanceOf(NaiDeliveryError)
  })
})
