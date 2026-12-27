// Image URLs in main-process answers (nais-image://local/?...) and the server's same-origin route
// for them (/media?...), which the web client rewrites them to (server-client/server-api.ts).

export const NAIS_IMAGE_PREFIX = 'nais-image://local/'
export const MEDIA_PATH = '/media'

/**
 * `nais-image://local/?path=…` → `/media?path=…`. Only strings that start with the prefix are
 * image URLs; text that merely contains it (a prompt, a note) is left alone.
 */
export function toMediaUrl(value: string): string {
  return value.startsWith(NAIS_IMAGE_PREFIX)
    ? `${MEDIA_PATH}${value.slice(NAIS_IMAGE_PREFIX.length)}`
    : value
}
