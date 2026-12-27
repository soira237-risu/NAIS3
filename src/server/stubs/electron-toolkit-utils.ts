/* eslint-disable @typescript-eslint/no-empty-function -- Electron calls with nothing to do on a server are deliberate no-ops */
// Replaces @electron-toolkit/utils in the server bundle; the real package requires `electron`.

export const is = {
  dev: false
}

export const electronApp = {
  setAppUserModelId(): void {}
}

export const optimizer = {
  watchWindowShortcuts(): void {}
}
