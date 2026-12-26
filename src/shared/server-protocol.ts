// Names on the wire between the NAIS3 server (src/server/http) and its web client
// (src/renderer/src/server-client). Both sides import them from here so they cannot drift.

/** Invoke header listing the uploads it uses, `<id>,<id>` (src/server/http/file-transfer.ts) */
export const FILES_HEADER = 'x-nais-files'
/** Invoke header `1`: files the handler saves come back as downloads */
export const DOWNLOAD_HEADER = 'x-nais-download'

/** First event on every stream: which server process this is ({ bootId }) */
export const HELLO_EVENT = 'nais:hello'
/** Sent to every stream when the process is about to exit for a restart */
export const RESTARTING_EVENT = 'nais:restarting'

/** Invoke header `1`: card lists answer with thumbnail references (src/server/http/thumb-refs.ts) */
export const THUMB_REFS_HEADER = 'x-nais-thumb-refs'
/** A thumbnail reference in a card list is this prefix and the thumbnail's hash */
export const THUMB_REF_PREFIX = 'nais-thumb:'
/** The card lists that can answer with thumbnail references */
export const THUMB_CHANNELS: ReadonlySet<string> = new Set([
  'chars:list',
  'vibes:list',
  'crefs:list'
])

/** A file a save dialog produced, listed in an invoke answer as `downloads` */
export interface DownloadInfo {
  token: string
  name: string
  size: number
}
