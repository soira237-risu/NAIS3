// Server side of the Electron shim. The shim modules (`app`, `ipcMain`, `BrowserWindow`, ...) write
// into this hub, and the server transport reads from it: invoke handlers, broadcast events and
// protocol handlers. Nothing here knows about HTTP.

/** Something that can receive IPC events: every connected client, or a single one. */
export interface IpcSender {
  send(channel: string, ...args: unknown[]): void
  isDestroyed(): boolean
}

/** The subset of Electron's IpcMainInvokeEvent that main-process handlers read. */
export interface InvokeEvent {
  sender: IpcSender
}

export type InvokeHandler = (event: InvokeEvent, ...args: unknown[]) => unknown
export type ProtocolHandler = (request: Request) => Response | Promise<Response>
export type BroadcastListener = (channel: string, args: unknown[]) => void

const handlers = new Map<string, InvokeHandler>()
const protocolHandlers = new Map<string, ProtocolHandler>()
const privilegedSchemes = new Set<string>()
const broadcastListeners = new Set<BroadcastListener>()

let markReady: () => void = () => {}
let readyScheduled = false
const ready = new Promise<void>((resolve) => {
  markReady = resolve
})

// ── invoke handlers (ipcMain.handle) ─────────────────────────────────

export function registerHandler(channel: string, handler: InvokeHandler): void {
  // Electron throws on a second registration for the same channel; keep that contract
  if (handlers.has(channel)) {
    throw new Error(`Attempted to register a second handler for '${channel}'`)
  }
  handlers.set(channel, handler)
  // registerIpcHandlers() registers every channel in one synchronous call, so the table is complete
  // once the turn that registered the first channel has finished
  if (!readyScheduled) {
    readyScheduled = true
    setImmediate(markReady)
  }
}

export function removeHandler(channel: string): void {
  handlers.delete(channel)
}

export function getHandler(channel: string): InvokeHandler | undefined {
  return handlers.get(channel)
}

export function listChannels(): string[] {
  return [...handlers.keys()]
}

/** Resolves once the main process has registered its invoke handlers. */
export function whenHandlersRegistered(): Promise<void> {
  return ready
}

/** Thrown by invoke() for a channel nobody registered. */
export class UnknownChannelError extends Error {
  constructor(readonly channel: string) {
    super(`No handler registered for '${channel}'`)
    this.name = 'UnknownChannelError'
  }
}

/**
 * Calls a registered handler the way ipcRenderer.invoke would. `sender` receives replies that the
 * handler addresses to the caller only (event.sender.send); it defaults to every client.
 */
export async function invoke(
  channel: string,
  args: unknown[],
  sender: IpcSender = allClients
): Promise<unknown> {
  const handler = handlers.get(channel)
  if (!handler) throw new UnknownChannelError(channel)
  return handler({ sender }, ...args)
}

// ── events (webContents.send) ────────────────────────────────────────

/** Subscribes to every event sent to all clients. Returns an unsubscribe function. */
export function onBroadcast(listener: BroadcastListener): () => void {
  broadcastListeners.add(listener)
  return () => {
    broadcastListeners.delete(listener)
  }
}

export function emitBroadcast(channel: string, args: unknown[]): void {
  for (const listener of broadcastListeners) {
    try {
      listener(channel, args)
    } catch (error) {
      // One broken subscriber must not stop the others or the main-process caller
      console.error(`Broadcast listener failed for '${channel}':`, error)
    }
  }
}

/** The sender that reaches every connected client. */
export const allClients: IpcSender = {
  send: (channel, ...args) => emitBroadcast(channel, args),
  isDestroyed: () => false
}

// ── custom protocols (protocol.handle) ───────────────────────────────

export function registerProtocolHandler(scheme: string, handler: ProtocolHandler): void {
  if (protocolHandlers.has(scheme)) {
    throw new Error(`The scheme '${scheme}' is already handled`)
  }
  protocolHandlers.set(scheme, handler)
}

export function removeProtocolHandler(scheme: string): void {
  protocolHandlers.delete(scheme)
}

export function getProtocolHandler(scheme: string): ProtocolHandler | undefined {
  return protocolHandlers.get(scheme)
}

export function listProtocolSchemes(): string[] {
  return [...protocolHandlers.keys()]
}

export function addPrivilegedSchemes(schemes: string[]): void {
  for (const scheme of schemes) privilegedSchemes.add(scheme)
}

export function listPrivilegedSchemes(): string[] {
  return [...privilegedSchemes]
}
