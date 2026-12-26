// A fake OS keychain (electron's safeStorage) and settings table for the token store tests.
// vi.mock is hoisted above the imports, so a test loads it from its mock factories:
//   vi.mock('electron', () => import('./support/keychain-fake').then((m) => m.electronMock))
//   vi.mock('../src/main/db/index', () => import('./support/keychain-fake').then((m) => m.dbMock))
// and imports `keychain` from here to read and shape the stored values.

const settings = new Map<string, string>()
const state = { available: true, writes: 0 }

/**
 * Like real OS ciphertext: a "v10" header and unprintable bytes, so a run without the keychain
 * that took it for plain text would get a garbage string.
 */
function encryptString(value: string): Buffer {
  const body = Buffer.from(value, 'utf-8').map((byte) => byte ^ 0xa5)
  return Buffer.concat([Buffer.from('v10'), body])
}

function decryptString(buf: Buffer): string {
  if (!state.available) throw new Error('safeStorage unavailable')
  if (buf.subarray(0, 3).toString() !== 'v10') throw new Error('bad ciphertext')
  return Buffer.from(buf.subarray(3).map((byte) => byte ^ 0xa5)).toString('utf-8')
}

const db = {
  prepare(sql: string) {
    return {
      get: (key: string) => {
        const value = settings.get(key)
        return value === undefined ? undefined : { value }
      },
      run: (key: string, value?: string) => {
        state.writes++
        if (sql.startsWith('DELETE')) settings.delete(key)
        else settings.set(key, value as string)
      }
    }
  },
  transaction<T>(fn: () => T) {
    // Like better-sqlite3, a failure rolls back every change made inside the transaction
    return () => {
      const snapshot = new Map(settings)
      try {
        return fn()
      } catch (err) {
        settings.clear()
        for (const [k, v] of snapshot) settings.set(k, v)
        throw err
      }
    }
  }
}

export const keychain = { settings, state, encryptString, decryptString, db }

export const electronMock = {
  // token-store-lock reads its messages through src/main/i18n.ts, which imports `app`
  app: {},
  safeStorage: {
    isEncryptionAvailable: () => state.available,
    encryptString: (value: string) => {
      if (!state.available) throw new Error('safeStorage unavailable')
      return encryptString(value)
    },
    decryptString
  }
}

export const dbMock = { getDb: () => db }
