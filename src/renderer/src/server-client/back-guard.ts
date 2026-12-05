// The app has no router, so it never adds browser history entries: the phone's back button (and
// the back gesture of an installed PWA) leaves the app on the first press. This keeps a short pile
// of extra entries, the guards, on top of the page's own entry. A back press pops one of them, which
// reaches the page as `popstate`, and the app decides what "back" means (back-actions.ts).
//
// Guards are only ever added while the user is clicking or tapping. Chrome skips history entries
// that a page added without a user gesture, and an entry added that way marks every entry of the
// page as skippable (history manipulation intervention, crbug.com/1248529) — the back button would
// then leave the app at once. For the same reason nothing is added after a back press: the pile is
// deep enough for a series of presses, and the next tap fills it up again.

const GUARD_KEY = 'naisBackGuard'
const DEPTH_KEY = 'naisBackDepth'

/** Back presses the app can take in a row without the screen being touched in between */
export const GUARD_DEPTH = 8

/** How long "press back again to leave" stays armed — the app's info toast is visible for as long */
export const LEAVE_WINDOW_MS = 3000

// A mouse's back button is already handled by lib/nav-history; the browser navigates back too
const MOUSE_BACK_BUTTON = 3
const MOUSE_BACK_GRACE_MS = 600
const MOUSE_BACK_HELD_MS = 5000
// Our own step back to the page's entry lands as a popstate within this time, or it never will
const OWN_MOVE_MS = 700

export interface BackGuardOptions {
  target: Window
  /** A back press reached the app. Returns false when there was nothing left to go back from */
  onBack: () => boolean
  /** Nothing was left: the next back press within the window leaves the app */
  onLeaveHint: () => void
  leaveWindowMs?: number
  /** Whether the event is a click or tap of the user (the default: a trusted event) */
  isUserGesture?: (event: Event) => boolean
}

/** How many guard entries lie below and including this one. The page's own entry is 0 */
function depthOf(state: unknown): number {
  if (typeof state !== 'object' || state === null) return 0
  const record = state as Record<string, unknown>
  if (record[GUARD_KEY] !== true) return 0
  const depth = record[DEPTH_KEY]
  // A guard without a depth is the single guard of an earlier version
  return typeof depth === 'number' && Number.isInteger(depth) && depth > 0 ? depth : 1
}

/** Starts catching back presses. Returns a function that stops it (the guard entries stay) */
export function installBackGuard({
  target,
  onBack,
  onLeaveHint,
  leaveWindowMs = LEAVE_WINDOW_MS,
  isUserGesture = (event) => event.isTrusted
}: BackGuardOptions): () => void {
  const { history } = target
  let depth = depthOf(history.state)
  // Our own history.go() back to the page's entry is on its way until this time
  let steppingDownUntil = 0
  let leaveTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let mouseBackHeld = false
  let mouseBackAt = Number.NEGATIVE_INFINITY

  const steppingDown = (): boolean => Date.now() < steppingDownUntil

  const cancelLeave = (): void => {
    if (leaveTimer !== null) clearTimeout(leaveTimer)
    if (retryTimer !== null) clearTimeout(retryTimer)
    leaveTimer = null
    retryTimer = null
  }

  /** Adds guards up to the full depth. Only called from a click or tap */
  const fill = (): void => {
    let next = depthOf(history.state)
    try {
      while (next < GUARD_DEPTH) {
        next++
        history.pushState({ [GUARD_KEY]: true, [DEPTH_KEY]: next }, '')
      }
    } catch {
      // Safari refuses more than 100 pushState calls in 30 seconds; the next tap tries again
    }
    depth = depthOf(history.state)
  }

  /** Goes down to the page's own entry, so the browser itself handles the next back press */
  const stepDown = (): void => {
    const here = depthOf(history.state)
    if (here === 0) return
    steppingDownUntil = Date.now() + OWN_MOVE_MS
    history.go(-here)
  }

  const startLeaveWindow = (restoreTo: number): void => {
    cancelLeave()
    stepDown()
    // A browser may drop a history.go() made while its back animation still runs
    retryTimer = setTimeout(() => {
      retryTimer = null
      stepDown()
    }, OWN_MOVE_MS)
    // The window passed without a second press: guard again. Going forward into entries that
    // already exist adds nothing, so it needs no gesture
    leaveTimer = setTimeout(() => {
      cancelLeave()
      const here = depthOf(history.state)
      if (here < restoreTo) history.go(restoreTo - here)
    }, leaveWindowMs)
  }

  const onPopState = (): void => {
    const before = depth
    const now = depthOf(history.state)
    depth = now
    if (now === 0 && steppingDown()) {
      steppingDownUntil = 0
      return
    }
    // Forward: the browser's forward button, or our own way back up
    if (now >= before) return

    // A release outside the window never arrives, so a held button counts only for a while
    const byMouse =
      Date.now() - mouseBackAt < (mouseBackHeld ? MOUSE_BACK_HELD_MS : MOUSE_BACK_GRACE_MS)
    if (byMouse) {
      history.go(before - now)
      return
    }
    if (onBack()) return
    onLeaveHint()
    startLeaveWindow(before)
  }

  // Using the app again cancels a pending leave and fills the pile up
  const onGesture = (event: Event): void => {
    if (!isUserGesture(event)) return
    if (target.navigator?.userActivation?.isActive === false) return
    // Entries added now would be cut off, or mistaken for a back press, when our own step lands
    if (steppingDown()) return
    cancelLeave()
    fill()
  }

  const onMouseButton = (event: MouseEvent): void => {
    if (event.button !== MOUSE_BACK_BUTTON) return
    mouseBackHeld = event.type === 'mousedown'
    mouseBackAt = Date.now()
  }

  // The page came back from the browser's page cache
  const onPageShow = (): void => {
    depth = depthOf(history.state)
  }

  // Capture phase: a component that stops an event must not hide it from the guard
  const capture = { capture: true, passive: true }
  target.addEventListener('popstate', onPopState)
  target.addEventListener('pageshow', onPageShow)
  // A click follows every tap, mouse click and keyboard activation, always with a fresh gesture.
  // Until the first one there is no guard: back still leaves an untouched app
  target.addEventListener('click', onGesture, capture)
  target.addEventListener('mousedown', onMouseButton, capture)
  target.addEventListener('mouseup', onMouseButton, capture)

  return () => {
    target.removeEventListener('popstate', onPopState)
    target.removeEventListener('pageshow', onPageShow)
    target.removeEventListener('click', onGesture, capture)
    target.removeEventListener('mousedown', onMouseButton, capture)
    target.removeEventListener('mouseup', onMouseButton, capture)
    cancelLeave()
  }
}
