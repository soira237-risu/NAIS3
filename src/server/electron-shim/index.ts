// Stand-in for the `electron` module in the server bundle (aliased in vite.server.config.ts).
// src/main/** imports these names unchanged; the server reads the results through ./hub.
export { app } from './app'
export { BrowserWindow } from './window'
export { net, protocol } from './net'
export { safeStorage } from './safe-storage'
export {
  ClipboardItem,
  Notification,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  shell
} from './native'
