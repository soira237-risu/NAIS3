/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 'server' in the web client built by vite.server-client.config.ts; unset elsewhere */
  readonly VITE_NAIS_RUNTIME?: 'server'
}
