/* eslint-disable @typescript-eslint/no-empty-function -- Electron calls with nothing to do on a server are deliberate no-ops */
import { EventEmitter } from 'node:events'

// Replaces electron-updater in the server bundle. The real package requires `electron` at load
// time; the server image is updated by pulling a new container image instead.

class ServerAutoUpdater extends EventEmitter {
  autoDownload = false
  autoInstallOnAppQuit = false

  async checkForUpdates(): Promise<null> {
    return null
  }

  async downloadUpdate(): Promise<string[]> {
    throw new Error('Automatic updates are not available on the server')
  }

  quitAndInstall(): void {}
}

export const autoUpdater = new ServerAutoUpdater()

export default { autoUpdater }
