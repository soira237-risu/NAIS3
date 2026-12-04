import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'

async function bootstrap(): Promise<void> {
  // Keep the browser runtime out of Electron's eager renderer path.
  // The NAIS3 server's web client (vite.server-client.config.ts) talks to its server instead.
  if (import.meta.env.VITE_NAIS_RUNTIME === 'server')
    await import('./server-client/install-server-api')
  else if (!window.nais) await import('./browser/install-browser-api')
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  )
}

void bootstrap()
