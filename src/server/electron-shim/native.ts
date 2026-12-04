/* eslint-disable @typescript-eslint/no-empty-function -- Electron calls with nothing to do on a server are deliberate no-ops */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { app } from './app'
import { registerHandler, removeHandler, type InvokeHandler } from './hub'

// Desktop integrations with no server counterpart. Calls that would only change the desktop
// (open a folder, show a toast) do nothing; calls whose result the caller relies on (clipboard,
// file dialogs) fail or report cancellation instead of pretending to succeed. The client handles
// those features itself (see the server-client package).

class ServerIpcMain extends EventEmitter {
  handle(channel: string, handler: InvokeHandler): void {
    registerHandler(channel, handler)
  }

  handleOnce(channel: string, handler: InvokeHandler): void {
    registerHandler(channel, (event, ...args) => {
      removeHandler(channel)
      return handler(event, ...args)
    })
  }

  removeHandler(channel: string): void {
    removeHandler(channel)
  }
}

export const ipcMain = new ServerIpcMain()

export const dialog = {
  // File dialogs are replaced by uploads/downloads in the transport layer; until a request carries
  // files, the server answers as if the user cancelled
  async showOpenDialog(): Promise<{ canceled: boolean; filePaths: string[] }> {
    return { canceled: true, filePaths: [] }
  },
  async showSaveDialog(): Promise<{ canceled: boolean; filePath: string }> {
    return { canceled: true, filePath: '' }
  },
  async showMessageBox(): Promise<{ response: number; checkboxChecked: boolean }> {
    return { response: 0, checkboxChecked: false }
  },
  showErrorBox(title: string, content: string): void {
    console.error(`${title}\n${content}`)
    app.noteErrorShown()
  }
}

export const shell = {
  async openExternal(): Promise<void> {},
  async openPath(): Promise<string> {
    return ''
  },
  showItemInFolder(): void {}
}

class ServerNativeImage {
  constructor(private readonly png: Buffer | null) {}

  isEmpty(): boolean {
    return !this.png || this.png.length === 0
  }

  toPNG(): Buffer {
    return this.png ?? Buffer.alloc(0)
  }
}

export const nativeImage = {
  createFromBuffer: (buffer: Buffer) => new ServerNativeImage(buffer),
  createFromPath: (path: string) => {
    try {
      return new ServerNativeImage(readFileSync(path))
    } catch {
      return new ServerNativeImage(null)
    }
  },
  createEmpty: () => new ServerNativeImage(null)
}

export class ClipboardItem {
  constructor(readonly items: Record<string, unknown>) {}
}

const noClipboard = (): never => {
  throw new Error('The server has no clipboard; copy on the client instead')
}

export const clipboard = {
  write: async (): Promise<void> => noClipboard(),
  writeText: noClipboard,
  writeImage: noClipboard,
  readText: (): string => ''
}

export class Notification extends EventEmitter {
  static isSupported(): boolean {
    return false
  }

  show(): void {}
  close(): void {}
}
