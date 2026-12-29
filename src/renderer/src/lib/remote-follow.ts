/**
 * Keeps a store in step with the server when another device changes what it holds (or may have,
 * after a gap in the events): reads it again and applies the answer, but never over something the
 * user is doing here. Those edits are saved first; the read after them then has everything.
 */

/** Changes come in bursts (one per keystroke for some fields): one read for each burst */
export const FOLLOW_DELAY_MS = 250
/** An edit made here this recently may not have reached the server yet */
export const FOLLOW_QUIET_MS = 400

export interface RemoteFollower {
  /** `now` skips the wait for the rest of a burst */
  follow: (now?: boolean) => void
  stop: () => void
}

export interface RemoteFollowOptions<T> {
  /** False while there is nothing to keep in step (not loaded yet; loading reads the newest) */
  ready: () => boolean
  /** What a local edit replaces: compared by identity */
  local: () => readonly unknown[]
  subscribe: (listener: () => void) => () => void
  /** Edits here that still have to reach the server */
  busy?: () => boolean
  read: () => Promise<T>
  apply: (value: T) => void
}

export function followRemote<T>(options: RemoteFollowOptions<T>): RemoteFollower {
  let timer: ReturnType<typeof setTimeout> | undefined
  let reading = false
  let again = false
  let applying = false
  let stopped = false
  let shown = options.local()
  let editedAt = Number.NEGATIVE_INFINITY

  const same = (a: readonly unknown[], b: readonly unknown[]): boolean =>
    a.every((value, i) => value === b[i])

  const unsubscribe = options.subscribe(() => {
    const next = options.local()
    if (same(shown, next)) return
    shown = next
    if (!applying) editedAt = Date.now()
  })

  const schedule = (delay: number): void => {
    clearTimeout(timer)
    if (!stopped) timer = setTimeout(() => void run(), delay)
  }

  async function run(): Promise<void> {
    if (reading) {
      again = true
      return
    }
    if (!options.ready()) return
    const quiet = editedAt + FOLLOW_QUIET_MS - Date.now()
    if (quiet > 0 || options.busy?.()) return schedule(Math.max(quiet, FOLLOW_DELAY_MS))
    reading = true
    again = false
    const before = options.local()
    try {
      const value = await options.read()
      if (stopped) return
      // Edited while reading: the answer may be from before that edit
      if (!same(before, options.local()) || options.busy?.()) again = true
      else {
        applying = true
        try {
          options.apply(value)
        } finally {
          applying = false
        }
      }
    } catch {
      // Not reachable: coming back to the server asks for everything again ('events:missed')
    } finally {
      reading = false
    }
    if (again) schedule(FOLLOW_DELAY_MS)
  }

  return {
    follow: (now = false) => (now ? void run() : schedule(FOLLOW_DELAY_MS)),
    stop: () => {
      stopped = true
      clearTimeout(timer)
      unsubscribe()
    }
  }
}
