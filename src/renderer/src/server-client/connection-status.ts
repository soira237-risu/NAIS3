// Whether this page can reach the NAIS3 server, for the banner (connection-banner.tsx). Two things
// tell: the event stream (server-api.ts keeps one open) and the requests the app makes. A stream
// that breaks usually comes back within a second or two, so it gets a short grace period; a
// request that failed is something the user may have just done, so it shows at once.

export const STREAM_GRACE_MS = 2500

export interface ConnectionStatusOptions {
  onChange: (reachable: boolean) => void
  /** Asks the server whether it is there (GET /healthz) */
  probe: () => Promise<boolean>
  /** Opens the event stream again */
  reconnect: () => void
  isHidden?: () => boolean
  graceMs?: number
  probeDelayMs?: (attempt: number) => number
}

export interface ConnectionStatus {
  streamOpened(): void
  streamFailed(): void
  requestAnswered(): void
  requestFailed(): void
  /** The device lost its network: no point in waiting */
  networkLost(): void
  /** The page is shown again; phones cut the stream while it is in the background */
  shown(): void
  /** The user's "try again", or the device got its network back */
  retry(): void
  readonly reachable: boolean
}

export function createConnectionStatus(options: ConnectionStatusOptions): ConnectionStatus {
  const graceMs = options.graceMs ?? STREAM_GRACE_MS
  const probeDelay =
    options.probeDelayMs ?? ((attempt: number) => Math.min(1000 * 2 ** attempt, 8000))
  let streamOpen = true
  let streamLost = false
  let requestLost = false
  let reachable = true
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let probeTimer: ReturnType<typeof setTimeout> | undefined
  let probeAttempt = 0

  function update(): void {
    const next = !streamLost && !requestLost
    if (next === reachable) return
    reachable = next
    clearTimeout(probeTimer)
    probeAttempt = 0
    if (!reachable) scheduleProbe()
    options.onChange(reachable)
  }

  function startGrace(): void {
    clearTimeout(graceTimer)
    graceTimer = setTimeout(() => {
      // Nobody is looking; shown() starts over
      if (streamOpen || options.isHidden?.()) return
      streamLost = true
      update()
    }, graceMs)
  }

  /** While unreachable, asks now and then: a failed request alone would never be corrected */
  function scheduleProbe(): void {
    clearTimeout(probeTimer)
    probeTimer = setTimeout(() => void probeNow(), probeDelay(probeAttempt++))
  }

  async function probeNow(): Promise<void> {
    clearTimeout(probeTimer)
    const ok = await options.probe().catch(() => false)
    if (reachable) return
    if (ok) {
      requestLost = false
      // The server is back but the stream is not: do not wait for the browser's own retry
      if (!streamOpen) options.reconnect()
      update()
    }
    if (!reachable) scheduleProbe()
  }

  return {
    streamOpened() {
      streamOpen = true
      streamLost = false
      requestLost = false
      clearTimeout(graceTimer)
      update()
    },
    streamFailed() {
      // The browser reports every retry; the first one counts
      if (!streamOpen) return
      streamOpen = false
      startGrace()
    },
    requestAnswered() {
      requestLost = false
      update()
    },
    requestFailed() {
      requestLost = true
      update()
    },
    networkLost() {
      streamOpen = false
      streamLost = true
      update()
    },
    shown() {
      if (!streamOpen && !streamLost) startGrace()
    },
    retry() {
      if (!streamOpen) options.reconnect()
      if (!reachable) void probeNow()
    },
    get reachable() {
      return reachable
    }
  }
}
