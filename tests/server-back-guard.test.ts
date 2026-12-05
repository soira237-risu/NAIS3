import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installBackGuard, LEAVE_WINDOW_MS } from '../src/renderer/src/server-client/back-guard'

// The back button of a phone (or an installed PWA) reaching the app instead of leaving it:
// one guard entry on top of the page's own, re-entered with history.forward() after every press.

/**
 * A browser tab's session history, as far as the guard can tell. A back press from the first entry
 * leaves the app. Like in a browser, history.forward() lands later and fires popstate.
 */
class FakeTab extends EventTarget {
  entries: unknown[] = [null]
  index = 0
  left = false
  pushes = 0

  readonly history = {
    owner: this as FakeTab,
    get state(): unknown {
      return this.owner.entries[this.owner.index]
    },
    pushState(state: unknown): void {
      const tab = this.owner
      tab.entries = [...tab.entries.slice(0, tab.index + 1), state]
      tab.index++
      tab.pushes++
    },
    forward(): void {
      const tab = this.owner
      setTimeout(() => {
        if (tab.index >= tab.entries.length - 1) return
        tab.index++
        tab.dispatchEvent(new Event('popstate'))
      }, 0)
    }
  }

  /** The browser's own back button */
  pressBack(): void {
    if (this.index === 0) {
      this.left = true
      return
    }
    this.index--
    this.dispatchEvent(new Event('popstate'))
  }

  get onGuard(): boolean {
    return (this.history.state as { naisBackGuard?: boolean } | null)?.naisBackGuard === true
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
  stop = installBackGuard({ target: tab.asWindow(), onBack: back, onLeaveHint })
  return { onBack: back, onLeaveHint }
}

/** Lets history.forward() land */
const settle = (): void => {
  vi.advanceTimersByTime(1)
}

beforeEach(() => {
  vi.useFakeTimers()
  tab = new FakeTab()
})

afterEach(() => {
  stop?.()
  stop = null
  vi.useRealTimers()
})

describe('back guard', () => {
  it('adds one guard entry on top of the page', () => {
    install(() => true)
    expect(tab.entries).toHaveLength(2)
    expect(tab.index).toBe(1)
    expect(tab.onGuard).toBe(true)
  })

  it('does not add a second guard when the page is reloaded on the guard entry', () => {
    tab.entries = [null, { naisBackGuard: true }]
    tab.index = 1
    install(() => true)
    expect(tab.pushes).toBe(0)
    expect(tab.entries).toHaveLength(2)
  })

  it('hands a back press to the app and stays in the app', () => {
    const { onBack, onLeaveHint } = install(() => true)
    tab.pressBack()
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onLeaveHint).not.toHaveBeenCalled()
    expect(tab.left).toBe(false)
    settle()
    expect(tab.onGuard).toBe(true)
  })

  it('re-enters the popped guard instead of pushing a new entry after a back press', () => {
    install(() => true)
    for (let press = 0; press < 5; press++) {
      tab.pressBack()
      settle()
    }
    // Chrome would skip an entry pushed after a back press without a new gesture
    expect(tab.pushes).toBe(1)
    expect(tab.entries).toHaveLength(2)
    expect(tab.onGuard).toBe(true)
    expect(tab.left).toBe(false)
  })

  it('handles every press of a quick series', () => {
    const { onBack } = install(() => true)
    for (let press = 0; press < 4; press++) {
      tab.pressBack()
      settle()
    }
    expect(onBack).toHaveBeenCalledTimes(4)
  })

  it('hints once nothing is left, and lets the next press leave the app', () => {
    const { onBack, onLeaveHint } = install(() => false)
    tab.pressBack()
    expect(onLeaveHint).toHaveBeenCalledTimes(1)
    settle()
    expect(tab.onGuard).toBe(false)
    tab.pressBack()
    expect(tab.left).toBe(true)
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('guards again when the leave window passes without a second press', () => {
    const { onBack, onLeaveHint } = install(() => false)
    tab.pressBack()
    vi.advanceTimersByTime(LEAVE_WINDOW_MS - 1)
    expect(tab.onGuard).toBe(false)
    vi.advanceTimersByTime(2)
    expect(tab.onGuard).toBe(true)
    expect(tab.pushes).toBe(1)

    tab.pressBack()
    expect(tab.left).toBe(false)
    expect(onBack).toHaveBeenCalledTimes(2)
    expect(onLeaveHint).toHaveBeenCalledTimes(2)
  })

  it('guards again as soon as the app is used during the leave window', () => {
    const { onBack } = install(() => false)
    tab.pressBack()
    tab.dispatchEvent(new Event('pointerup'))
    settle()
    expect(tab.onGuard).toBe(true)

    tab.pressBack()
    expect(tab.left).toBe(false)
    expect(onBack).toHaveBeenCalledTimes(2)
    // The cancelled timer must not disturb the new leave window
    vi.advanceTimersByTime(LEAVE_WINDOW_MS - 10)
    expect(tab.onGuard).toBe(false)
  })

  it('leaves a mouse back button to the app’s own handler', () => {
    const { onBack, onLeaveHint } = install(() => false)
    tab.dispatchEvent(mouse('mousedown', 3))
    tab.dispatchEvent(mouse('mouseup', 3))
    tab.pressBack()
    expect(onBack).not.toHaveBeenCalled()
    expect(onLeaveHint).not.toHaveBeenCalled()
    settle()
    expect(tab.onGuard).toBe(true)

    // An ordinary click is not a back button
    vi.advanceTimersByTime(5000)
    tab.dispatchEvent(mouse('mousedown', 0))
    tab.dispatchEvent(mouse('mouseup', 0))
    tab.pressBack()
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('pushes a new guard when the popped entry is gone', () => {
    install(() => true)
    tab.pressBack()
    // Something else replaced the forward entries before forward() could land
    tab.entries = [null]
    vi.advanceTimersByTime(1000)
    expect(tab.onGuard).toBe(true)
    expect(tab.pushes).toBe(2)
  })

  it('repairs a lost guard on the next gesture', () => {
    install(() => true)
    tab.entries = [null]
    tab.index = 0
    tab.dispatchEvent(new Event('keydown'))
    expect(tab.onGuard).toBe(true)
  })

  it('stops handling back presses once removed', () => {
    const { onBack } = install(() => true)
    stop?.()
    stop = null
    tab.pressBack()
    expect(onBack).not.toHaveBeenCalled()
    tab.dispatchEvent(new Event('pointerup'))
    settle()
    expect(tab.onGuard).toBe(false)
  })
})
