import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { IpcInvokeMap } from '../src/shared/types'
import { fake, startServer, type RunningServer } from './support/server-harness'

// NAI tokens on the server with and without NAIS_SECRET_KEY, against the built bundle
// (`pnpm run test:server`). The shim's safeStorage seals tokens with AES-256-GCM under the key;
// without one the main process keeps its plaintext (base64) fallback. Four cases:
//  (a) with a key: stored encrypted, read back after a restart, and used for NovelAI requests
//  (b) saved without a key, then the key added: the old token still reads; the next save encrypts
//  (c) key changed or removed: the server runs, reports the store as locked, and accepts a new
//      token once the locked one is deleted
//  (d) the key never appears in the server's output or in any answer

const TOKEN_ONE = 'pst-secret-key-test-one'
const TOKEN_TWO = 'pst-secret-key-test-two'
const KEY_A = `nais-test-key-a-${randomBytes(12).toString('hex')}`
const KEY_B = `nais-test-key-b-${randomBytes(12).toString('hex')}`
const ACCOUNTS_KEY = 'nai_accounts_encrypted'

const dirs: string[] = []
/** Every response body and server log seen, for case (d) */
const seen: string[] = []

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  // (d) also over everything the other cases produced
  for (const text of seen) {
    expect(text).not.toContain(KEY_A)
    expect(text).not.toContain(KEY_B)
  }
})

function newDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nais3-secret-key-'))
  dirs.push(dir)
  return dir
}

async function call<C extends keyof IpcInvokeMap>(
  server: RunningServer,
  channel: C,
  request?: IpcInvokeMap[C]['req']
): Promise<IpcInvokeMap[C]['res']> {
  const response = await fetch(`${server.base}/api/invoke/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: request === undefined ? '' : JSON.stringify(request)
  })
  const text = await response.text()
  seen.push(text)
  const body = JSON.parse(text) as { result?: unknown; error?: string }
  if (!response.ok) throw new Error(`${channel}: ${response.status} ${body.error}`)
  return body.result as IpcInvokeMap[C]['res']
}

async function run<T>(
  dataDir: string,
  key: string | undefined,
  body: (server: RunningServer) => Promise<T>
): Promise<T> {
  const server = await startServer(dataDir, { env: { NAIS_SECRET_KEY: key } })
  try {
    return await body(server)
  } finally {
    await server.stop()
    seen.push(server.output())
  }
}

type Stored = { kind: 'encrypted'; bytes: Buffer } | { kind: 'plaintext'; text: string }

/** The raw settings value: AES-GCM values start with 'v19' (src/server/electron-shim/safe-storage.ts) */
async function stored(server: RunningServer): Promise<Stored> {
  const { value } = await call(server, 'settings:get', { key: ACCOUNTS_KEY })
  expect(value).toBeTruthy()
  const bytes = Buffer.from(value!, 'base64')
  return bytes.subarray(0, 3).toString('latin1') === 'v19'
    ? { kind: 'encrypted', bytes }
    : { kind: 'plaintext', text: bytes.toString('utf-8') }
}

async function tokens(server: RunningServer): Promise<string[]> {
  const list = await call(server, 'nai:listAccounts')
  const out: string[] = []
  for (const account of list.accounts) {
    const { token } = await call(server, 'nai:revealAccountToken', { id: account.id })
    if (token) out.push(token)
  }
  return out.sort()
}

describe('NAIS_SECRET_KEY', () => {
  it('(a) encrypts the token with the key and reads it back after a restart', async () => {
    const dataDir = newDataDir()
    await run(dataDir, KEY_A, async (server) => {
      const status = await call(server, 'nai:tokenStatus')
      expect(status.plaintextStorage).toBe(false)
      const added = await call(server, 'nai:addAccount', { token: TOKEN_ONE, label: 'one' })
      expect(added.valid).toBe(true)
      const raw = await stored(server)
      expect(raw.kind).toBe('encrypted')
      if (raw.kind === 'encrypted') expect(raw.bytes.toString('latin1')).not.toContain(TOKEN_ONE)
    })

    await run(dataDir, KEY_A, async (server) => {
      const list = await call(server, 'nai:listAccounts')
      expect(list.locked).toBe(false)
      expect(list.accounts.map((account) => account.label)).toEqual(['one'])
      expect(await tokens(server)).toEqual([TOKEN_ONE])
      // ...and the decrypted token is what NovelAI receives
      await fake.reset(server.control)
      const balance = await call(server, 'nai:balance')
      expect(typeof balance.anlas).toBe('number')
      const requests = await fake.requests(server.control)
      expect(requests.length).toBeGreaterThan(0)
      expect(requests.every((request) => request.token === TOKEN_ONE)).toBe(true)
    })
  }, 90_000)

  it('(b) keeps reading a token saved without a key and encrypts from the next save', async () => {
    const dataDir = newDataDir()
    await run(dataDir, undefined, async (server) => {
      expect((await call(server, 'nai:tokenStatus')).plaintextStorage).toBe(true)
      expect((await call(server, 'nai:addAccount', { token: TOKEN_ONE })).valid).toBe(true)
      const raw = await stored(server)
      expect(raw.kind).toBe('plaintext')
      if (raw.kind === 'plaintext') expect(raw.text).toContain(TOKEN_ONE)
    })

    await run(dataDir, KEY_A, async (server) => {
      const list = await call(server, 'nai:listAccounts')
      expect(list.locked).toBe(false)
      expect(list.plaintextStorage).toBe(false)
      expect(await tokens(server)).toEqual([TOKEN_ONE])
      // Reading does not rewrite the value
      expect((await stored(server)).kind).toBe('plaintext')
      // The next save does, with the key
      expect((await call(server, 'nai:addAccount', { token: TOKEN_TWO })).valid).toBe(true)
      const raw = await stored(server)
      expect(raw.kind).toBe('encrypted')
      if (raw.kind === 'encrypted') {
        expect(raw.bytes.toString('latin1')).not.toContain(TOKEN_ONE)
        expect(raw.bytes.toString('latin1')).not.toContain(TOKEN_TWO)
      }
    })

    await run(dataDir, KEY_A, async (server) => {
      expect(await tokens(server)).toEqual([TOKEN_ONE, TOKEN_TWO])
    })
  }, 120_000)

  it('(c) runs with a changed or missing key, reports the tokens as locked, and takes a new one', async () => {
    const dataDir = newDataDir()
    await run(dataDir, KEY_A, async (server) => {
      expect((await call(server, 'nai:addAccount', { token: TOKEN_ONE })).valid).toBe(true)
    })

    for (const key of [KEY_B, undefined]) {
      await run(dataDir, key, async (server) => {
        expect(
          (await (await fetch(`${server.base}/healthz`)).json()) as { ok: boolean }
        ).toMatchObject({ ok: true })
        const list = await call(server, 'nai:listAccounts')
        expect(list).toMatchObject({
          accounts: [],
          activeId: null,
          locked: true,
          lockReason: 'keychain'
        })
        const status = await call(server, 'nai:tokenStatus')
        expect(status).toMatchObject({ hasToken: false, locked: true, lockReason: 'keychain' })
        expect((await call(server, 'nai:revealToken')).token).toBeNull()
        // Nothing overwrites the locked value until the user deletes it
        const refused = await call(server, 'nai:addAccount', { token: TOKEN_TWO })
        expect(refused.valid).toBe(false)
        expect((await stored(server)).kind).toBe('encrypted')
        // A generation is refused instead of reaching NovelAI without a token
        await fake.reset(server.control)
        await call(server, 'nai:balance').catch(() => undefined)
        expect((await fake.requests(server.control)).filter((r) => r.hasAuthorization)).toEqual([])
      })
    }

    // The original key still opens it: nothing was lost while it was locked
    await run(dataDir, KEY_A, async (server) => {
      expect(await tokens(server)).toEqual([TOKEN_ONE])
    })

    // "Enter the token again": delete the locked store, add a token under the new key
    await run(dataDir, KEY_B, async (server) => {
      await call(server, 'nai:deleteToken')
      expect((await call(server, 'nai:listAccounts')).locked).toBe(false)
      expect((await call(server, 'nai:addAccount', { token: TOKEN_TWO })).valid).toBe(true)
      expect(await tokens(server)).toEqual([TOKEN_TWO])
    })
    await run(dataDir, KEY_B, async (server) => {
      expect(await tokens(server)).toEqual([TOKEN_TWO])
    })
  }, 180_000)

  it('(d) never puts the key in output or answers, including errors', async () => {
    const dataDir = newDataDir()
    await run(dataDir, KEY_A, async (server) => {
      await call(server, 'nai:addAccount', { token: TOKEN_ONE })
      // Error paths: an unknown channel, a broken request, a refused token
      await call(server, 'test:nope' as keyof IpcInvokeMap).catch(() => undefined)
      const broken = await fetch(`${server.base}/api/invoke/nai:addAccount`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json'
      })
      seen.push(await broken.text())
      await call(server, 'nai:addAccount', { token: 'not-a-token' })
      seen.push(await (await fetch(`${server.base}/healthz`)).text())
    })
    await run(dataDir, KEY_B, async (server) => {
      await call(server, 'nai:addAccount', { token: TOKEN_TWO })
      await call(server, 'nai:listAccounts')
    })
    expect(seen.length).toBeGreaterThan(5)
    for (const text of seen) {
      expect(text).not.toContain(KEY_A)
      expect(text).not.toContain(KEY_B)
    }
  }, 90_000)
})
