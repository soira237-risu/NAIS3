// File names that come from outside the server (an uploaded file's name, a save dialog's
// suggested name) become one path segment inside a server-owned temporary folder. They keep the
// readable name and the extension, which handlers use to tell file types apart, and can never
// name another folder.

const MAX_NAME_BYTES = 180
// Windows refuses these as a whole name (with or without an extension)
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

/** The last segment of a path written with either separator (`a/b\c.txt` → `c.txt`). */
export function lastPathSegment(value: string): string {
  const parts = value.split(/[/\\]/)
  return parts[parts.length - 1] ?? ''
}

function truncateUtf8(value: string, maxBytes: number): string {
  let out = ''
  let bytes = 0
  for (const char of value) {
    const size = Buffer.byteLength(char)
    if (bytes + size > maxBytes) break
    out += char
    bytes += size
  }
  return out
}

/**
 * One safe path segment from an untrusted file name: no separators or characters Windows
 * rejects, no control characters, not `.`/`..`, not a reserved device name, at most 180 bytes
 * (the extension is kept when the name is shortened). Empty input gives `fallback`.
 */
export function safeFileName(value: string, fallback = 'file'): string {
  let name = lastPathSegment(value)
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .trim()
    // Windows drops trailing dots and spaces, which would change the name on disk
    .replace(/[. ]+$/, '')
  if (/^\.+$/.test(name)) name = ''
  if (!name) return fallback
  if (RESERVED.test(name)) name = `_${name}`
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ''
  const stem = truncateUtf8(
    ext ? name.slice(0, dot) : name,
    MAX_NAME_BYTES - Buffer.byteLength(ext)
  )
  return `${stem}${ext}`
}

/** Extension without the dot, lower case (`photo.PNG` → `png`, `README` → ``). */
export function fileExtension(name: string): string {
  const segment = lastPathSegment(name)
  const dot = segment.lastIndexOf('.')
  return dot > 0 ? segment.slice(dot + 1).toLowerCase() : ''
}
