import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RestartOverlay } from './restart-overlay'
import type { ServerLifecycleState } from './server-lifecycle'

let root: Root | null = null

/** Shows (or updates) the overlay for a restarting server; 'running' removes it. */
export function renderRestartOverlay(state: ServerLifecycleState): void {
  const app = document.getElementById('root')
  if (state === 'running') {
    root?.unmount()
    root = null
    document.getElementById('nais-restart-overlay')?.remove()
    app?.removeAttribute('inert')
    return
  }
  if (!root) {
    const host = document.createElement('div')
    host.id = 'nais-restart-overlay'
    document.body.appendChild(host)
    root = createRoot(host)
  }
  // Nothing behind the overlay can be used while the server is away
  app?.setAttribute('inert', '')
  root.render(createElement(RestartOverlay, { state }))
}
