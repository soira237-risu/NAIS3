/* eslint-disable @typescript-eslint/no-empty-function -- Electron calls with nothing to do on a server are deliberate no-ops */
import { EventEmitter } from 'node:events'
import { app } from './app'
import { allClients, type IpcSender } from './hub'

// On the server, every connected browser together plays the part of the one application window:
// getAllWindows()/getFocusedWindow() return that virtual window, and its webContents.send()
// reaches every client. Windows the main process constructs itself (the main window, the
// migration progress window) have no screen to appear on, so they are inert.

class ServerWebContents extends EventEmitter {
  private zoomFactor = 1

  constructor(private readonly target: IpcSender | null) {
    super()
  }

  send(channel: string, ...args: unknown[]): void {
    this.target?.send(channel, ...args)
  }

  isDestroyed(): boolean {
    return false
  }

  // Zoom is the browser's own business; the value only round-trips for callers that read it back
  getZoomFactor(): number {
    return this.zoomFactor
  }

  setZoomFactor(factor: number): void {
    this.zoomFactor = factor
  }

  setWindowOpenHandler(): void {}

  loadURL(): Promise<void> {
    return Promise.resolve()
  }

  loadFile(): Promise<void> {
    return Promise.resolve()
  }

  openDevTools(): void {}
}

export class BrowserWindow extends EventEmitter {
  readonly webContents: ServerWebContents
  private destroyed = false

  constructor(_options?: unknown, target: IpcSender | null = null) {
    super()
    this.webContents = new ServerWebContents(target)
    // Electron announces every new window on `app`
    if (target === null) setImmediate(() => app.emit('browser-window-created', {}, this))
  }

  static getAllWindows(): BrowserWindow[] {
    return [clientsWindow]
  }

  static getFocusedWindow(): BrowserWindow | null {
    return clientsWindow
  }

  loadURL(): Promise<void> {
    return Promise.resolve()
  }

  loadFile(): Promise<void> {
    return Promise.resolve()
  }

  show(): void {}
  hide(): void {}
  focus(): void {}
  blur(): void {}
  restore(): void {}
  minimize(): void {}
  maximize(): void {}
  unmaximize(): void {}
  setClosable(): void {}
  setBackgroundColor(): void {}
  setTitle(): void {}

  // The clients window has no "unfocused" state the server could observe
  isFocused(): boolean {
    return true
  }

  isMinimized(): boolean {
    return false
  }

  isMaximized(): boolean {
    return false
  }

  isVisible(): boolean {
    return true
  }

  close(): void {
    if (this !== clientsWindow) this.destroy()
  }

  destroy(): void {
    if (this === clientsWindow || this.destroyed) return
    this.destroyed = true
    this.emit('closed')
  }

  isDestroyed(): boolean {
    return this.destroyed
  }
}

/** The virtual window that stands for every connected client. */
export const clientsWindow = new BrowserWindow(undefined, allClients)
