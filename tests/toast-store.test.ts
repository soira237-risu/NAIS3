import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast, useToastStore } from '../src/renderer/src/stores/toast-store'

function clearToasts(): void {
  for (const item of useToastStore.getState().toasts) useToastStore.getState().dismiss(item.id)
}

function lastId(): number {
  const { toasts } = useToastStore.getState()
  return toasts[toasts.length - 1].id
}

describe('toast auto-dismiss pause', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearToasts()
  })

  afterEach(() => {
    clearToasts()
    vi.useRealTimers()
  })

  it('keeps the toast while focus remains after the mouse leaves', () => {
    toast('saved')
    const id = lastId()
    useToastStore.getState().pause(id, 'hover')
    useToastStore.getState().pause(id, 'focus')
    useToastStore.getState().resume(id, 'hover')
    vi.advanceTimersByTime(10_000)
    expect(useToastStore.getState().toasts.map((t) => t.id)).toEqual([id])

    useToastStore.getState().resume(id, 'focus')
    vi.advanceTimersByTime(2_000)
    expect(useToastStore.getState().toasts).toHaveLength(1)
    vi.advanceTimersByTime(1_000)
    expect(useToastStore.getState().toasts).toHaveLength(0)
  })

  it('keeps the toast while hovered after focus leaves', () => {
    toast('failed', 'error')
    const id = lastId()
    useToastStore.getState().pause(id, 'focus')
    useToastStore.getState().pause(id, 'hover')
    useToastStore.getState().resume(id, 'focus')
    vi.advanceTimersByTime(10_000)
    expect(useToastStore.getState().toasts).toHaveLength(1)

    useToastStore.getState().resume(id, 'hover')
    vi.advanceTimersByTime(5_000)
    expect(useToastStore.getState().toasts).toHaveLength(0)
  })
})
