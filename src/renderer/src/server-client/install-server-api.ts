import { t } from '../lib/i18n'
import { toast } from '../stores/toast-store'
import { goBackInApp } from './back-actions'
import { installBackGuard } from './back-guard'
import { createBrowserFileIo } from './file-channels'
import { browserLocalChannels } from './local-channels'
import { createConnectionStatus } from './connection-status'
import { createServerApi } from './server-api'
import { createServerLifecycle } from './server-lifecycle'
import { openIndexedDbThumbCache } from './thumb-cache'

// Loaded by main.tsx in the web client build (VITE_NAIS_RUNTIME === 'server') before the app
// renders: window.nais talks to the NAIS3 server this page was served from.

// Loaded now, while the server is up: it is shown exactly when the server is not
const overlay = import('./restart-overlay-root')

const lifecycle = createServerLifecycle({
  fetch: (input, init) => fetch(input, init),
  reload: () => window.location.reload(),
  onStateChange: (state) => {
    void overlay.then(({ renderRestartOverlay }) => renderRestartOverlay(state))
  }
})

const local = browserLocalChannels()

// Loaded now for the same reason as the overlay
const banner = import('./connection-banner-root')

const connection = createConnectionStatus({
  probe: async () => (await fetch('/healthz', { cache: 'no-store' })).ok,
  reconnect: () => api.reconnect(),
  isHidden: () => document.visibilityState !== 'visible',
  onChange: () => {
    void banner.then(({ renderConnectionBanner }) =>
      renderConnectionBanner(connection.reachable, connection.retry)
    )
  }
})
window.addEventListener('offline', () => connection.networkLost())
window.addEventListener('online', () => connection.retry())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') connection.shown()
})

const api = createServerApi({
  fetch: (input, init) => fetch(input, init),
  createEventSource: (url) => new EventSource(url),
  document,
  files: createBrowserFileIo(document),
  localChannels: local.channels,
  beforeInvoke: local.beforeInvoke,
  onEventSource: (source) => lifecycle.attach(source),
  // Card thumbnails stay in the browser between page loads instead of coming with every list
  thumbCache: openIndexedDbThumbCache(),
  connection,
  unreachableMessage: () => t('ui.serverUnreachable')
})
window.nais = api

// The browser's back button walks back through the app instead of leaving it on the first press
installBackGuard({
  target: window,
  onBack: goBackInApp,
  onLeaveHint: () => toast(t('ui.pressBackAgainToLeave'))
})
