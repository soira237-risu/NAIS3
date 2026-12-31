import { BrowserWindow } from 'electron'
import { focusedOrFirstWindow } from '../dialogs'
import { applyZoom } from '../zoom'
import { handle } from './handle'

export function registerWindowHandlers(): void {
  handle('window:control', ({ action }) => {
    const win = focusedOrFirstWindow()
    if (!win) return
    if (action === 'minimize') win.minimize()
    else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize()
    else win.close()
  })

  handle('window:setBackground', ({ color }) => {
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return
    for (const win of BrowserWindow.getAllWindows()) win.setBackgroundColor(color)
  })

  handle('window:getZoom', () => {
    const win = focusedOrFirstWindow()
    return { factor: win ? win.webContents.getZoomFactor() : 1 }
  })

  handle('window:zoom', ({ command }) => {
    const win = focusedOrFirstWindow()
    if (!win || !['in', 'out', 'reset'].includes(command)) return { factor: 1 }
    return { factor: applyZoom(win.webContents, command) }
  })
}
