import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GUARD_DEPTH,
  installBackGuard,
  LEAVE_WINDOW_MS
} from '../src/renderer/src/server-client/back-guard'

// The back button of a phone (or an installed PWA) reaching the app instead of leaving it:
// a pile of guard entries on top of the page's own, added only while the user taps.

interface Entry {
  state: unknown
  skippable: boolean
}

/**
 * A browser tab's session history, with Chrome's history manipulation intervention: an entry added
 * without a user gesture (none at all, or none since the last back/forward) makes every entry of
 * the page skippable, a gesture clears that, and the back button skips skippable entries. A back
 * press with nowhere to go leaves the app. history.go() lands later and fires popstate.
 */
class FakeTab extends EventTarget {
  entries: Entry[] = [{ state: null, skippable: false }]
  index = 0
  left = false
  pushes = 0
  pushesWithoutGesture = 0
  /** history.go() calls the browser drops (as during a back animation) */
  dropGo = 0
  navigator: { userActivation?: { isActive: boolean } } = {}
  private gesture = false

  readonly history = {
    owner: this as FakeTab,
    get state(): unknown {
      return this.owner.entries[this.owner.index].state
    },
    pushState(state: unknown): void {
      const tab = this.owner
      tab.entries = [...tab.entries.slice(0, tab.index + 1), { state, skippable: false }]
      tab.index++
      tab.pushes++
      if (!tab.gesture) {
        tab.pushesWithoutGesture++
        for (const entry of tab.entries) entry.skippable = true
      }
    },
    go(delta: number): void {
      const tab = this.owner
      setTimeout(() => {
        if (tab.dropGo > 0) {
          tab.dropGo--
          return
        }
        const next = tab.index + delta
        if (next < 0 || next >= tab.entries.length) return
        tab.index = next
        tab.gesture = false
        tab.dispatchEvent(new Event('popstate'))
      }, 0)
    }
  }

  /** The user taps something in the app */
  tap(): void {
    this.gesture = true
    for (const entry of this.entries) entry.skippable = false
    this.dispatchEvent(Object.assign(new Event('click'), { byUser: true }))
  }

  /** The browser's own back button */
  pressBack(): void {
    let next = this.index - 1
    while (next >= 0 && this.entries[next].skippable) next--
    if (next < 0) {
      this.left = true
      return
    }
    this.index = next
    this.gesture = false
    this.dispatchEvent(new Event('popstate'))
  }

  /** The browser's own forward button */
  pressForward(): void {
    if (this.index >= this.entries.length - 1) return
    this.index++
    this.gesture = false
    this.dispatchEvent(new Event('popstate'))
  }

  get depth(): number {
    const state = this.history.state as { naisBackGuard?: boolean; naisBackDepth?: number } | null
    return state?.naisBackGuard ? (state.naisBackDepth ?? 1) : 0
  }

  asWindow(): Window {
    return this as unknown as Window
  }
}

function mouse(type: 'mousedown' | 'mouseup', button: number): Event {
  return Object.assign(new Event(type), { button })
}

let tab: FakeTab
let stop: (() => void) | null = null

function install(onBack: () => boolean): {
  onBack: ReturnType<typeof vi.fn>
  onLeaveHint: ReturnType<typeof vi.fn>
} {
  const back = vi.fn(onBack)
  const onLeaveHint = vi.fn()
  stop = installBackGuard({
    target: tab.asWindow(),
    onBack: back,
    onLeaveHint,
    isUserGesture: (event) => (event as Event & { byUser?: boolean }).byUser === true
  })
  return { onBack: back, onLeaveHint }
}

/** Lets history.go() land */
const settle = (): void => {
  vi.advanceTimersByTime(1)
}

beforeEach(() => {
  vi.useFakeTimers()
  tab = new FakeTab()
})

afterEach(() => {
  // No scenario may add an entry the browser would skip
  expect(tab.pushesWithoutGesture).toBe(0)
  stop?.()
  stop = null
  vi.useRealTimers()
})

describe('back guard', () => {
  it('adds nothing until the user taps: back leaves an untouched app', () => {
    const { onBack } = install(() => true)
    expect(tab.pushes).toBe(0)
    tab.pressBack()
    expect(tab.left).toBe(true)
    expect(onBack).not.toHaveBeenCalled()
  })

  it('piles up the guards on the first tap', () => {
    install(() => true)
    tab.tap()
    expect(tab.entries).toHaveLength(1 + GUARD_DEPTH)
    expect(tab.depth).toBe(GUARD_DEPTH)
    expect(tab.entries.some((entry) => entry.skippable)).toBe(false)
  })

  it('ignores a click that is not the user’s', () => {
    install(() => true)
    tab.dispatchEvent(new Event('click'))
    expect(tab.pushes).toBe(0)
  })

  it('adds nothing when the browser reports no user activation', () => {
    install(() => true)
    tab.navigator = { userActivation: { isActive: false } }
    tab.tap()
    expect(tab.pushes).toBe(0)
    tab.navigator = { userActivation: { isActive: true } }
    tab.tap()
    expect(tab.depth).toBe(GUARD_DEPTH)
  })

  it('hands a back press to the app and stays in the app', () => {
    const { onBack, onLeaveHint } = install(() => true)
    tab.tap()
    tab.pressBack()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onLeaveHint).not.toHaveBeenCalled()
    expect(tab.left).toBe(false)
    expect(tab.depth).toBe(GUARD_DEPTH - 1)
  })

  it('adds no entry after a back press', () => {
    install(() => true)
    tab.tap()
    const pushes = tab.pushes
    tab.pressBack()
    vi.advanceTimersByTime(LEAVE_WINDOW_MS * 2)
    // Chrome would skip an entry pushed after a back press without a new gesture
    expect(tab.pushes).toBe(pushes)
  })

  it('takes a whole series of presses without the screen being touched', () => {
    const { onBack } = install(() => true)
    tab.tap()
    for (let press = 0; press < GUARD_DEPTH; press++) tab.pressBack()
    expect(onBack).toHaveBeenCalledTimes(GUARD_DEPTH)
    expect(tab.left).toBe(false)
    // The pile is used up: the browser handles the next one
    tab.pressBack()
    expect(tab.left).toBe(true)
  })

  it('fills the pile up again on the next tap, without growing the history', () => {
    const { onBack } = install(() => true)
    tab.tap()
    for (let round = 0; round < 5; round++) {
      tab.pressBack()
      tab.pressBack()
      tab.pressBack()
      tab.tap()
      expect(tab.depth).toBe(GUARD_DEPTH)
      expect(tab.entries).toHaveLength(1 + GUARD_DEPTH)
    }
    expect(onBack).toHaveBeenCalledTimes(15)
    expect(tab.left).toBe(false)
  })

  it('hints once nothing is left, and lets the next press leave the app', () => {
    const { onBack, onLeaveHint } = install(() => false)
    tab.tap()
    tab.pressBack()
    expect(onLeaveHint).toHaveBeenCalledTimes(1)
    settle()
    // Down on the page's own entry: the browser handles the second press
    expect(tab.depth).toBe(0)
    expect(tab.index).toBe(0)
    tab.pressBack()
    expect(tab.left).toBe(true)
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('steps down again when the browser dropped the first attempt', () => {
    const { onBack } = install(() => false)
    tab.tap()
    tab.dropGo = 1
    tab.pressBack()
    settle()
    expect(tab.depth).toBe(GUARD_DEPTH - 1)
    vi.advanceTimersByTime(800)
    expect(tab.depth).toBe(0)
    tab.pressBack()
    expect(tab.left).toBe(true)
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('guards again when the leave window passes without a second press', () => {
    const { onBack, onLeaveHint } = install(() => false)
    tab.tap()
    const pushes = tab.pushes
    tab.pressBack()
    vi.advanceTimersByTime(LEAVE_WINDOW_MS - 1)
    expect(tab.depth).toBe(0)
    vi.advanceTimersByTime(2)
    expect(tab.depth).toBe(GUARD_DEPTH)
    expect(tab.pushes).toBe(pushes)

    tab.pressBack()
    expect(tab.left).toBe(false)
    expect(onBack).toHaveBeenCalledTimes(2)
    expect(onLeaveHint).toHaveBeenCalledTimes(2)
  })

  it('guards again as soon as the app is used during the leave window', () => {
    const { onBack } = install(() => false)
    tab.tap()
    tab.pressBack()
    vi.advanceTimersByTime(1000)
    expect(tab.depth).toBe(0)
    tab.tap()
    expect(tab.depth).toBe(GUARD_DEPTH)
    expect(tab.entries).toHaveLength(1 + GUARD_DEPTH)

    tab.pressBack()
    expect(tab.left).toBe(false)
    expect(onBack).toHaveBeenCalledTimes(2)
    // The cancelled timer of the first window must not disturb the second one
    vi.advanceTimersByTime(LEAVE_WINDOW_MS - 1000)
    expect(tab.depth).toBe(0)
  })

  it('does not take the browser’s forward button for a back press', () => {
    const { onBack } = install(() => true)
    tab.tap()
    tab.pressBack()
    tab.pressForward()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(tab.depth).toBe(GUARD_DEPTH)
  })

  it('leaves a mouse back button to the app’s own handler', () => {
    const { onBack, onLeaveHint } = install(() => false)
    tab.tap()
    tab.dispatchEvent(mouse('mousedown', 3))
    tab.dispatchEvent(mouse('mouseup', 3))
    tab.pressBack()
    expect(onBack).not.toHaveBeenCalled()
    expect(onLeaveHint).not.toHaveBeenCalled()
    settle()
    expect(tab.depth).toBe(GUARD_DEPTH)

    // An ordinary click is not a back button
    vi.advanceTimersByTime(5000)
    tab.dispatchEvent(mouse('mousedown', 0))
    tab.dispatchEvent(mouse('mouseup', 0))
    tab.pressBack()
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('carries on from the single guard of an earlier version after a reload', () => {
    tab.entries = [
      { state: null, skippable: false },
      { state: { naisBackGuard: true }, skippable: false }
    ]
    tab.index = 1
    const { onBack } = install(() => true)
    expect(tab.pushes).toBe(0)
    tab.pressBack()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(tab.left).toBe(false)
    tab.tap()
    expect(tab.depth).toBe(GUARD_DEPTH)
    expect(tab.entries).toHaveLength(1 + GUARD_DEPTH)
  })

  it('keeps working when the page is reloaded in the middle of the pile', () => {
    install(() => true)
    tab.tap()
    tab.pressBack()
    tab.pressBack()
    stop?.()
    // A reload: a new page instance on the same entry, the history as it was
    const { onBack } = install(() => true)
    expect(tab.depth).toBe(GUARD_DEPTH - 2)
    tab.pressBack()
    expect(onBack).toHaveBeenCalledTimes(1)
    tab.tap()
    expect(tab.entries).toHaveLength(1 + GUARD_DEPTH)
  })

  it('stops handling back presses once removed', () => {
    const { onBack } = install(() => true)
    tab.tap()
    stop?.()
    stop = null
    const pushes = tab.pushes
    tab.pressBack()
    expect(onBack).not.toHaveBeenCalled()
    tab.tap()
    expect(tab.pushes).toBe(pushes)
  })
})
