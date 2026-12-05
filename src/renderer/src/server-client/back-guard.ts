// The app has no router, so it never adds browser history entries: the phone's back button (and
// the back gesture of an installed PWA) leaves the app on the first press. This keeps one extra
// entry, the guard, on top of the page's own entry. A back press then pops the guard, which reaches
// the page as `popstate`, and the app decides what "back" means (back-actions.ts).
//
// Chrome skips history entries that a page added without a user gesture, and after a back press it
// asks for a new gesture before another pushState counts (history manipulation intervention,
// crbug.com/1248529). So the guard is never recreated after a back press: the popped entry is still
// there one step forward, and history.forward() re-enters it without adding anything.

const GUARD_KEY = 'naisBackGuard'

/** How long "press back again to leave" stays armed — the app's info toast is visible for as long */
export const LEAVE_WINDOW_MS = 3000

// A mouse's back button is already handled by lib/nav-history; the browser may navigate back too
const MOUSE_BACK_BUTTON = 3
const MOUSE_BACK_GRACE_MS = 600
const MOUSE_BACK_HELD_MS = 5000
const FORWARD_SETTLE_MS = 500

const GESTURE_EVENTS = ['pointerup', 'touchend', 'mousedown', 'keydown'] as const

export interface BackGuardOptions {
  target: Window
  /** A back press reached the app. Returns false when there was nothing left to go back from */
  onBack: () => boolean
  /** Nothing was left: the next back press within the window leaves the app */
  onLeaveHint: () => void
  leaveWindowMs?: number
}

function isGuard(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>)[GUARD_KEY] === true
  )
}

/** Starts catching back presses. Returns a function that stops it (the guard entry stays) */
export function installBackGuard({
  target,
  onBack,
  onLeaveHint,
  leaveWindowMs = LEAVE_WINDOW_MS
}: BackGuardOptions): () => void {
  const { history } = target
  // The guard entry sits one step forward: a back press popped it and nothing replaced it
  let guardAhead = false
  let forwardCheck: ReturnType<typeof setTimeout> | null = null
  let leaveTimer: ReturnType<typeof setTimeout> | null = null
  let mouseBackHeld = false
  let mouseBackAt = Number.NEGATIVE_INFINITY

  const pushGuard = (): void => history.pushState({ [GUARD_KEY]: true }, '')

  const arm = (): void => {
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer)
      leaveTimer = null
    }
    if (isGuard(history.state) || forwardCheck !== null) return
    if (!guardAhead) {
      pushGuard()
      return
    }
    guardAhead = false
    history.forward()
    // forward() lands later, as a popstate. If the entry is gone after all, add a new one
    forwardCheck = setTimeout(() => {
      forwardCheck = null
      if (!isGuard(history.state)) pushGuard()
    }, FORWARD_SETTLE_MS)
  }

  const onPopState = (): void => {
    if (isGuard(history.state)) {
      // Back on the guard (forward() landed, or the browser's forward button)
      guardAhead = false
      if (forwardCheck !== null) {
        clearTimeout(forwardCheck)
        forwardCheck = null
      }
      return
    }
    guardAhead = true
    // A release outside the window never arrives, so a held button counts only for a while
    const byMouse =
      Date.now() - mouseBackAt < (mouseBackHeld ? MOUSE_BACK_HELD_MS : MOUSE_BACK_GRACE_MS)
    if (byMouse || onBack()) {
      arm()
      return
    }
    // Leave the guard off for a moment, so the browser itself handles a second back press
    onLeaveHint()
    if (leaveTimer !== null) clearTimeout(leaveTimer)
    leaveTimer = setTimeout(() => {
      leaveTimer = null
      arm()
    }, leaveWindowMs)
  }

  // Using the app again cancels a pending leave, and repairs the guard if it was ever lost
  const onGesture = (): void => arm()

  const onMouseButton = (event: MouseEvent): void => {
    if (event.button !== MOUSE_BACK_BUTTON) return
    mouseBackHeld = event.type === 'mousedown'
    mouseBackAt = Date.now()
  }

  // Capture phase: a component that stops an event must not hide it from the guard
  const capture = { capture: true, passive: true }
  target.addEventListener('popstate', onPopState)
  for (const type of GESTURE_EVENTS) target.addEventListener(type, onGesture, capture)
  target.addEventListener('mousedown', onMouseButton, capture)
  target.addEventListener('mouseup', onMouseButton, capture)
  // Until the first gesture Chrome treats this entry as skippable: back still leaves an untouched app
  arm()

  return () => {
    target.removeEventListener('popstate', onPopState)
    for (const type of GESTURE_EVENTS) target.removeEventListener(type, onGesture, capture)
    target.removeEventListener('mousedown', onMouseButton, capture)
    target.removeEventListener('mouseup', onMouseButton, capture)
    if (forwardCheck !== null) clearTimeout(forwardCheck)
    if (leaveTimer !== null) clearTimeout(leaveTimer)
    forwardCheck = null
    leaveTimer = null
  }
}
