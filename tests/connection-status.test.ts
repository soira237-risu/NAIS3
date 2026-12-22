import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createConnectionStatus,
  STREAM_GRACE_MS,
  type ConnectionStatus
} from '../src/renderer/src/server-client/connection-status'

let changes: boolean[]
let serverUp: boolean
let hidden: boolean
let reconnect: ReturnType<typeof vi.fn<() => void>>
let status: ConnectionStatus

beforeEach(() => {
  vi.useFakeTimers()
  changes = []
  serverUp = true
  hidden = false
  reconnect = vi.fn<() => void>()
  status = createConnectionStatus({
    onChange: (reachable) => changes.push(reachable),
    probe: async () => serverUp,
    reconnect,
    isHidden: () => hidden
  })
})
afterEach(() => void vi.useRealTimers())

describe('connection status', () => {
  it('says nothing about a stream that comes back quickly', async () => {
    status.streamFailed()
    await vi.advanceTimersByTimeAsync(STREAM_GRACE_MS - 100)
    status.streamOpened()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(changes).toEqual([])
  })

  it('reports a stream that stays away, once, and its return', async () => {
    serverUp = false
    status.streamFailed()
    // The browser reports every retry; that must not push the notice back
    await vi.advanceTimersByTimeAsync(2000)
    status.streamFailed()
    await vi.advanceTimersByTimeAsync(600)
    expect(changes).toEqual([false])
    await vi.advanceTimersByTimeAsync(30_000)
    status.streamOpened()
    expect(changes).toEqual([false, true])
  })

  it('reports a failed request at once and clears it when the server answers again', async () => {
    serverUp = false
    status.requestFailed()
    expect(changes).toEqual([false])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(changes).toEqual([false])
    serverUp = true
    await vi.advanceTimersByTimeAsync(8000)
    expect(changes).toEqual([false, true])
    // The stream was fine all along
    expect(reconnect).not.toHaveBeenCalled()
  })

  it('opens the stream itself once the server answers the probe', async () => {
    serverUp = false
    status.networkLost()
    expect(changes).toEqual([false])
    serverUp = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(reconnect).toHaveBeenCalled()
    // Still unreachable until the stream is really open
    expect(changes).toEqual([false])
    status.streamOpened()
    expect(changes).toEqual([false, true])
  })

  it('"try again" asks right away', async () => {
    serverUp = false
    status.requestFailed()
    serverUp = true
    status.retry()
    await vi.advanceTimersByTimeAsync(0)
    expect(changes).toEqual([false, true])
  })

  it('stays quiet while the page is in the background', async () => {
    hidden = true
    status.streamFailed()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(changes).toEqual([])
    // Shown again: the usual grace, then the notice
    hidden = false
    status.shown()
    await vi.advanceTimersByTimeAsync(STREAM_GRACE_MS - 100)
    expect(changes).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(changes).toEqual([false])
  })
})
