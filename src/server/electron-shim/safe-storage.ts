import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

// safeStorage for the server. With NAIS_SECRET_KEY set, strings are sealed with AES-256-GCM under a
// key derived from it; without one, encryption is reported as unavailable and the main process
// falls back to its existing plaintext storage and warning.
//
// Layout: 'v19' | iv (12) | auth tag (16) | ciphertext. The 'v1x' prefix matches what the main
// process recognises as encrypted, so a value it cannot open is treated as locked (not corrupt);
// '9' keeps it apart from Electron's own 'v10'/'v11' values.

const PREFIX = Buffer.from('v19', 'latin1')
const IV_BYTES = 12
const TAG_BYTES = 16

function secretKey(): Buffer | null {
  const secret = process.env['NAIS_SECRET_KEY']
  if (!secret) return null
  return createHash('sha256').update(secret, 'utf-8').digest()
}

export const safeStorage = {
  isEncryptionAvailable(): boolean {
    return secretKey() !== null
  },

  getSelectedStorageBackend(): string {
    return secretKey() ? 'nais_secret_key' : 'basic_text'
  },

  encryptString(plainText: string): Buffer {
    const key = secretKey()
    if (!key) throw new Error('Encryption is not available: NAIS_SECRET_KEY is not set')
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(plainText, 'utf-8'), cipher.final()])
    return Buffer.concat([PREFIX, iv, cipher.getAuthTag(), body])
  },

  decryptString(encrypted: Buffer): string {
    const key = secretKey()
    if (!key) throw new Error('Decryption is not available: NAIS_SECRET_KEY is not set')
    const minimum = PREFIX.length + IV_BYTES + TAG_BYTES
    if (encrypted.length < minimum || !encrypted.subarray(0, PREFIX.length).equals(PREFIX)) {
      throw new Error(
        'Error while decrypting the ciphertext provided to safeStorage.decryptString.'
      )
    }
    const iv = encrypted.subarray(PREFIX.length, PREFIX.length + IV_BYTES)
    const tag = encrypted.subarray(PREFIX.length + IV_BYTES, minimum)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    // final() throws when the key is wrong or the value was altered
    return Buffer.concat([decipher.update(encrypted.subarray(minimum)), decipher.final()]).toString(
      'utf-8'
    )
  }
}
