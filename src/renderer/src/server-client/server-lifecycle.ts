import type { EventSourceLike } from './server-api'

// Follows the server process this page talks to. Every event stream starts with `nais:hello`
// { bootId }; the server sends `nais:restarting` before it exits for a restart (after a backup
// restore, src/server/main.ts). A restarted server has a new database underneath the page — every
// store would be stale — so once a new process answers, the page is loaded again.
//
// Two ways to notice the new process, whichever comes first: the event stream reconnects and its
// hello carries a different bootId, or /healthz (polled while restarting) reports one. A page
// that missed the restarting event (a phone in the background) still sees the new bootId when its
// stream comes back.

export const HELLO_EVENT = 'nais:hello'
export const RESTARTING_EVENT = 'nais:restarting'

/** running → restarting (server announced it, waiting for the new one) → reloading */
export type ServerLifecycleState = 'running' | 'restarting' | 'reloading'

export interface ServerLifecycleOptions {
  fetch: typeof fetch
  reload: () => void
  onStateChange: (state: ServerLifecycleState) => void
  /** Delay before the n-th /healthz poll while restarting */
  pollDelayMs?: (attempt: number) => number
}

export interface ServerLifecycle {
  /** Listens for the server's lifecycle events on a (new) event stream */
  attach(source: EventSourceLike): void
  readonly state: ServerLifecycleState
  readonly bootId: string | null
}

function readBootId(data: unknown): string | null {
  if (typeof data !== 'string' || data === '') return null
  try {
    const parsed = JSON.parse(data) as { bootId?: unknown }
    return typeof parsed?.bootId === 'string' && parsed.bootId ? parsed.bootId : null
  } catch {
    return null
  }
}

export function createServerLifecycle(options: ServerLifecycleOptions): ServerLifecycle {
  const pollDelay = options.pollDelayMs ?? ((attempt: number) => Math.min(500 * 2 ** attempt, 5000))
  let state: ServerLifecycleState = 'running'
  let bootId: string | null = null
  let polling = false

  function setState(next: ServerLifecycleState): void {
    if (state === next) return
    state = next
    options.onStateChange(next)
  }

  function reload(): void {
    if (state === 'reloading') return
    setState('reloading')
    options.reload()
  }

  /** A process id from the server: the first one is ours, a different one means a restart. */
  function seen(id: string | null): void {
    if (!id) return
    if (bootId === null) bootId = id
    else if (id !== bootId) reload()
  }

  async function poll(): Promise<void> {
    if (polling) return
    polling = true
    try {
      for (let attempt = 0; state === 'restarting'; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, pollDelay(attempt)))
        if (state !== 'restarting') return
        try {
          const response = await options.fetch('/healthz', { cache: 'no-store' })
          if (!response.ok) continue
          const id = readBootId(await response.text())
          // The old process may still answer until it has closed its port
          if (id && id !== bootId) reload()
        } catch {
          // Not listening yet
        }
      }
    } finally {
      polling = false
    }
  }

  return {
    attach(source) {
      source.addEventListener(HELLO_EVENT, (event) => seen(readBootId(event.data)))
      source.addEventListener(RESTARTING_EVENT, (event) => {
        const id = readBootId(event.data)
        if (bootId === null && id) bootId = id
        if (state !== 'running') return
        setState('restarting')
        void poll()
      })
    },
    get state() {
      return state
    },
    get bootId() {
      return bootId
    }
  }
}
