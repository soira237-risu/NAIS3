import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The shim's app.exit(): exit hooks (the HTTP transport closing its streams) run before the
// process ends, relaunch() is reported to an IPC parent (scripts/run-server.mjs), and a hook that
// hangs cannot keep the process from exiting.

type AppModule = typeof import('../src/server/electron-shim/app')

let exitCalls: number[]
let sent: unknown[]
let originalSend: typeof process.send
let originalConnected: PropertyDescriptor | undefined

async function loadApp(): Promise<AppModule['app']> {
  vi.resetModules()
  return (await import('../src/server/electron-shim/app')).app
}

beforeEach(() => {
  exitCalls = []
  sent = []
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCalls.push(code ?? 0)
  }) as typeof process.exit)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  originalSend = process.send
  originalConnected = Object.getOwnPropertyDescriptor(process, 'connected')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  process.send = originalSend
  if (originalConnected) Object.defineProperty(process, 'connected', originalConnected)
  else delete (process as { connected?: boolean }).connected
})

describe('server app.exit', () => {
  it('runs the exit hooks to completion before the process exits', async () => {
    const app = await loadApp()
    const order: string[] = []
    app.onExit(async (info) => {
      order.push(`hook start ${JSON.stringify(info)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push('hook end')
    })
    app.exit(3)
    expect(exitCalls).toEqual([])
    await vi.waitFor(() => expect(exitCalls).toEqual([3]))
    expect(order).toEqual(['hook start {"code":3,"relaunch":false}', 'hook end'])
  })

  it('exits once: a second exit or quit while exiting changes nothing', async () => {
    const app = await loadApp()
    let calls = 0
    app.onExit(() => {
      calls++
    })
    app.exit(0)
    app.exit(1)
    app.quit()
    await vi.waitFor(() => expect(exitCalls).toEqual([0]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(exitCalls).toEqual([0])
    expect(calls).toBe(1)
  })

  it('reports relaunch() to the hooks and to an IPC parent, then exits with 0', async () => {
    const app = await loadApp()
    const hookInfo: unknown[] = []
    app.onExit((info) => {
      hookInfo.push(info)
    })
    process.send = ((
      message: unknown,
      _handle: unknown,
      _options: unknown,
      callback?: () => void
    ) => {
      sent.push(message)
      callback?.()
      return true
    }) as typeof process.send
    Object.defineProperty(process, 'connected', { value: true, configurable: true })

    app.relaunch()
    expect(app.isRelaunchRequested()).toBe(true)
    app.exit(0)
    await vi.waitFor(() => expect(exitCalls).toEqual([0]))
    expect(hookInfo).toEqual([{ code: 0, relaunch: true }])
    expect(sent).toEqual([{ type: 'nais:relaunch' }])
  })

  it('does not tell the parent about an ordinary exit', async () => {
    const app = await loadApp()
    process.send = ((message: unknown) => {
      sent.push(message)
      return true
    }) as typeof process.send
    Object.defineProperty(process, 'connected', { value: true, configurable: true })
    app.exit(0)
    await vi.waitFor(() => expect(exitCalls).toEqual([0]))
    expect(sent).toEqual([])
  })

  it('exits after the time limit when a hook never finishes, and survives a failing hook', async () => {
    vi.useFakeTimers()
    const app = await loadApp()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    app.onExit(() => new Promise<void>(() => {}))
    app.onExit(() => {
      throw new Error('broken hook')
    })
    app.exit(0)
    await vi.advanceTimersByTimeAsync(4900)
    expect(exitCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(exitCalls).toEqual([0])
  })

  it('goes through the quit events before exiting, as Electron does', async () => {
    const app = await loadApp()
    const order: string[] = []
    app.on('before-quit', () => order.push('before-quit'))
    app.on('will-quit', () => order.push('will-quit'))
    app.on('quit', () => order.push('quit'))
    app.onExit(() => {
      order.push('exit hook')
    })
    app.quit()
    await vi.waitFor(() => expect(exitCalls).toEqual([0]))
    expect(order).toEqual(['before-quit', 'will-quit', 'quit', 'exit hook'])
  })
})
