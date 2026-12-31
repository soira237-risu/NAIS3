// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueueItem, QueueItemState, QueueStatus } from '../src/shared/types'

const queueDoneAlert = vi.fn(async () => {})
vi.mock('../src/renderer/src/lib/completion-alert', () => ({ queueDoneAlert }))

const { bindGenerationEvents, useGenerationStore } =
  await import('../src/renderer/src/stores/generation-store')

function item(id: string, state: QueueItemState): QueueItem {
  return { id, state, request: {} as QueueItem['request'], filePath: `/${id}.png` }
}

function status(items: QueueItem[]): QueueStatus {
  return { items, running: items.some((i) => i.state === 'pending'), paused: false, delayMs: 0 }
}

describe('bindGenerationEvents batch completion alert', () => {
  let emitQueue: (queue: QueueStatus) => void
  let unbind: () => void

  beforeEach(() => {
    queueDoneAlert.mockClear()
    Object.defineProperty(window, 'nais', {
      configurable: true,
      value: {
        invoke: vi.fn(async () => ({ items: [], total: 0 })),
        on: vi.fn((channel: string, handler: (payload: unknown) => void) => {
          if (channel === 'queue:changed') emitQueue = handler
          return () => {}
        })
      }
    })
    useGenerationStore.setState({ queue: status([item('old', 'done')]) })
    unbind = bindGenerationEvents()
  })

  afterEach(() => unbind())

  it("counts only this batch's done/failed items even after old finished items are pruned", () => {
    emitQueue(status([item('old', 'done'), item('a', 'pending'), item('b', 'pending')]))
    emitQueue(status([item('old', 'done'), item('a', 'generating'), item('b', 'pending')]))
    // Broadcast after main pruned 'old' — cumulative counting would go wrong here
    emitQueue(status([item('a', 'done'), item('b', 'pending')]))
    emitQueue(status([item('a', 'done'), item('b', 'generating')]))
    emitQueue(status([item('b', 'failed')]))

    expect(queueDoneAlert).toHaveBeenCalledTimes(1)
    expect(queueDoneAlert).toHaveBeenCalledWith(1, 1, undefined)
  })

  it('restarts the count from zero for the next batch', () => {
    emitQueue(status([item('a', 'pending')]))
    emitQueue(status([item('a', 'done')]))
    emitQueue(status([item('a', 'done'), item('b', 'pending')]))
    emitQueue(status([item('a', 'done'), item('b', 'done')]))

    expect(queueDoneAlert.mock.calls).toEqual([
      [1, 0, undefined],
      [1, 0, undefined]
    ])
  })
})

describe('bindGenerationEvents after missed events', () => {
  const listeners = new Map<string, (payload: unknown) => void>()
  const invoke = vi.fn(async () => ({ items: [], total: 0 }))
  let unbind: () => void

  beforeEach(() => {
    listeners.clear()
    invoke.mockClear()
    Object.defineProperty(window, 'nais', {
      configurable: true,
      value: {
        invoke,
        on: (channel: string, handler: (payload: unknown) => void) => {
          listeners.set(channel, handler)
          return () => listeners.delete(channel)
        }
      }
    })
    useGenerationStore.setState({
      queue: status([]),
      hydrated: true,
      viewPinned: false,
      viewingFilePath: null,
      avgDurationMs: 10_000
    })
    unbind = bindGenerationEvents()
  })

  afterEach(() => {
    unbind()
    vi.useRealTimers()
  })

  it('reads the history again even when the queue status shows nothing new', () => {
    listeners.get('events:missed')!({})
    expect(invoke).toHaveBeenCalledWith('images:list', expect.anything())
  })

  it('shows the newest of the images that finished meanwhile', () => {
    listeners.get('queue:changed')!(status([item('a', 'generating'), item('b', 'pending')]))
    listeners.get('events:missed')!({})
    listeners.get('queue:changed')!(status([item('a', 'done'), item('b', 'done')]))
    expect(useGenerationStore.getState().viewingFilePath).toBe('/b.png')
  })

  it('does not take the time away for generation time', () => {
    vi.useFakeTimers()
    const emit = listeners.get('queue:changed')!
    emit(status([item('a', 'generating'), item('b', 'pending')]))
    vi.advanceTimersByTime(300_000)
    listeners.get('events:missed')!({})
    emit(status([item('a', 'done'), item('b', 'generating')]))
    expect(useGenerationStore.getState().avgDurationMs).toBe(10_000)
    // From here on completions are seen as they happen again
    vi.advanceTimersByTime(20_000)
    emit(status([item('a', 'done'), item('b', 'done')]))
    expect(useGenerationStore.getState().avgDurationMs).toBe(13_000)
  })
})
