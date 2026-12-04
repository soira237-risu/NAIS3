/* eslint-disable @typescript-eslint/no-empty-function -- Electron calls with nothing to do on a server are deliberate no-ops */
// Replaces @electron-toolkit/utils in the server bundle; the real package requires `electron`.

export const is = {
  dev: false
}

export const platform = {
  isWindows: process.platform === 'win32',
  isMacOS: process.platform === 'darwin',
  isLinux: process.platform === 'linux'
}

export const electronApp = {
  setAppUserModelId(): void {},
  setAutoLaunch(): boolean {
    return false
  },
  skipProxy(): Promise<void> {
    return Promise.resolve()
  }
}

export const optimizer = {
  watchWindowShortcuts(): void {},
  registerFramelessWindowIpc(): void {}
}
