import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ConnectionBanner } from './connection-banner'

let root: Root | null = null

export function renderConnectionBanner(reachable: boolean, onRetry: () => void): void {
  if (reachable) {
    root?.unmount()
    root = null
    document.getElementById('nais-connection-banner')?.remove()
    return
  }
  if (!root) {
    const host = document.createElement('div')
    host.id = 'nais-connection-banner'
    document.body.appendChild(host)
    root = createRoot(host)
  }
  root.render(createElement(ConnectionBanner, { onRetry }))
}
