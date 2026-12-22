import { createServer, type Server } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/i18n', () => ({ t: (id: string) => id }))

import {
  isUnsentRequestError,
  NaiDeliveryError,
  NaiHttpError,
  naiRequest
} from '../src/main/nai/request'

// Real sockets on localhost: what matters is how Node reports each failure.

const servers: { close: () => void }[] = []

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server: Server = createServer(handler as never)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push({
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
}

async function closedPort(): Promise<number> {
  const server = createTcpServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

const text = (response: Response): Promise<string> => response.text()
const failed = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => null,
    (error) => error
  )

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

describe('naiRequest', () => {
  it('returns what the reader makes of the answer', async () => {
    const url = await serve((_req, res) => res.end('ok'))
    await expect(naiRequest(url, {}, { timeoutMs: 5000 }, text)).resolves.toBe('ok')
  })

  it('a refused connection was never sent', async () => {
    const url = `http://127.0.0.1:${await closedPort()}/`
    const error = await failed(naiRequest(url, {}, { timeoutMs: 5000 }, text))
    expect(error).toBeInstanceOf(NaiDeliveryError)
    expect(error).toMatchObject({ delivery: 'unsent', message: 'ui.naiUnreachable' })
  })

  it('a connection cut after the request was sent is unknown', async () => {
    const url = await serve((req) => req.socket.destroy())
    const error = await failed(
      naiRequest(url, { method: 'POST', body: 'x' }, { timeoutMs: 5000 }, text)
    )
    expect(error).toMatchObject({ delivery: 'unknown', message: 'ui.naiConnectionLost' })
  })

  it('a body cut off half way is unknown', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': '100' })
      res.write('half')
      setTimeout(() => res.destroy(), 30)
    })
    const error = await failed(naiRequest(url, {}, { timeoutMs: 5000 }, text))
    expect(error).toMatchObject({ delivery: 'unknown', message: 'ui.naiConnectionLost' })
  })

  it('gives up on a server that never answers', async () => {
    const url = await serve(() => {})
    const error = await failed(naiRequest(url, {}, { timeoutMs: 60 }, text))
    expect(error).toMatchObject({ delivery: 'unknown', message: 'ui.naiTimedOut' })
  })

  it('lets a slow stream go on as long as data keeps coming, then stops a silent one', async () => {
    const url = await serve((_req, res) => {
      let sent = 0
      const timer = setInterval(() => {
        res.write('.')
        if (++sent === 5) clearInterval(timer)
      }, 60)
    })
    let chunks = 0
    const error = await failed(
      naiRequest(url, {}, { timeoutMs: 1000 }, async (response, extend) => {
        const reader = response.body!.getReader()
        while (!(await reader.read()).done) {
          chunks++
          extend(200)
        }
      })
    )
    expect(chunks).toBe(5)
    expect(error).toMatchObject({ delivery: 'unknown', message: 'ui.naiTimedOut' })
  })

  it("the user's cancel is an AbortError in every phase", async () => {
    const url = await serve(() => {})
    const controller = new AbortController()
    const pending = failed(
      naiRequest(url, {}, { timeoutMs: 5000, signal: controller.signal }, text)
    )
    setTimeout(() => controller.abort(), 30)
    expect(await pending).toMatchObject({ name: 'AbortError' })
    // Already cancelled: nothing is sent
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    expect(
      await failed(naiRequest(url, {}, { timeoutMs: 5000, signal: controller.signal }, text))
    ).toMatchObject({ name: 'AbortError' })
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('a lookup can always be repeated, but its HTTP status is kept', async () => {
    const silent = await serve(() => {})
    expect(
      await failed(naiRequest(silent, {}, { timeoutMs: 40, repeatable: true }, text))
    ).toMatchObject({ delivery: 'unsent' })
    const html = await serve((_req, res) => res.end('<html>login</html>'))
    expect(
      await failed(naiRequest(html, {}, { timeoutMs: 5000, repeatable: true }, (r) => r.json()))
    ).toMatchObject({ delivery: 'unsent' })
    const refused = failed(
      naiRequest(html, {}, { timeoutMs: 5000, repeatable: true }, async () => {
        throw new NaiHttpError('no', 401)
      })
    )
    expect(await refused).toMatchObject({ status: 401 })
  })

  it('passes errors of the reader through', async () => {
    const url = await serve((_req, res) => res.end('ok'))
    const own = new Error('no image in the answer')
    expect(
      await failed(
        naiRequest(url, {}, { timeoutMs: 5000 }, async () => {
          throw own
        })
      )
    ).toBe(own)
  })
})

describe('isUnsentRequestError', () => {
  const wrapped = (cause: unknown): Error => new TypeError('fetch failed', { cause })
  const socketError = (code: string, extra: object = {}): Error =>
    Object.assign(new Error(code), { code, ...extra })

  it.each([
    ['DNS', socketError('ENOTFOUND')],
    ['connect timeout', socketError('UND_ERR_CONNECT_TIMEOUT')],
    ['connect ETIMEDOUT', socketError('ETIMEDOUT', { syscall: 'connect' })],
    ['certificate', socketError('CERT_HAS_EXPIRED')],
    [
      'TLS handshake',
      Object.assign(
        new Error(
          'Client network socket disconnected before secure TLS connection was established'
        ),
        { code: 'ECONNRESET' }
      )
    ],
    [
      'every address refused',
      new AggregateError([
        socketError('ECONNREFUSED', { syscall: 'connect' }),
        socketError('ENETUNREACH', { syscall: 'connect' })
      ])
    ]
  ])('%s: not sent', (_name, cause) => {
    expect(isUnsentRequestError(wrapped(cause))).toBe(true)
  })

  it.each([
    ['reset', socketError('ECONNRESET', { syscall: 'read' })],
    ['read ETIMEDOUT', socketError('ETIMEDOUT', { syscall: 'read' })],
    ['socket closed', socketError('UND_ERR_SOCKET')],
    ['no cause', undefined]
  ])('%s: may have been sent', (_name, cause) => {
    expect(isUnsentRequestError(wrapped(cause))).toBe(false)
  })
})
