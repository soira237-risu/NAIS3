import { createElement } from 'react'
import { RestartOverlay } from './restart-overlay'
import type { ServerLifecycleState } from './server-lifecycle'
import { singletonRoot } from './singleton-root'

const overlay = singletonRoot('nais-restart-overlay')

/** Shows (or updates) the overlay for a restarting server; 'running' removes it. */
export function renderRestartOverlay(state: ServerLifecycleState): void {
  const app = document.getElementById('root')
  if (state === 'running') {
    overlay.remove()
    app?.removeAttribute('inert')
    return
  }
  // Nothing behind the overlay can be used while the server is away
  app?.setAttribute('inert', '')
  overlay.render(createElement(RestartOverlay, { state }))
}
