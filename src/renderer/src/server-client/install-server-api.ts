import { createBrowserFileIo } from './file-channels'
import { browserLocalChannels } from './local-channels'
import { createServerApi } from './server-api'
import { createServerLifecycle } from './server-lifecycle'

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

window.nais = createServerApi({
  fetch: (input, init) => fetch(input, init),
  createEventSource: (url) => new EventSource(url),
  document,
  files: createBrowserFileIo(document),
  localChannels: local.channels,
  beforeInvoke: local.beforeInvoke,
  onEventSource: (source) => lifecycle.attach(source)
})
