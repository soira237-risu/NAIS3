import { createElement } from 'react'
import { ConnectionBanner } from './connection-banner'
import { singletonRoot } from './singleton-root'

const banner = singletonRoot('nais-connection-banner')

export function renderConnectionBanner(reachable: boolean, onRetry: () => void): void {
  if (reachable) banner.remove()
  else banner.render(createElement(ConnectionBanner, { onRetry }))
}
