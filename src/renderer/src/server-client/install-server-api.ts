import { createBrowserFileIo } from './file-channels'
import { createServerApi } from './server-api'

// Loaded by main.tsx in the web client build (VITE_NAIS_RUNTIME === 'server') before the app
// renders: window.nais talks to the NAIS3 server this page was served from.
window.nais = createServerApi({
  fetch: (input, init) => fetch(input, init),
  createEventSource: (url) => new EventSource(url),
  document,
  files: createBrowserFileIo(document)
})
