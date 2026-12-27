import { join, resolve } from 'node:path'
import { DEFAULT_UPLOAD_LIMIT } from './file-transfer'
import { parseAllowedHosts } from './security'

// Environment for the HTTP server. NAIS_DATA_DIR is read by the shim (app.getPath).
//   NAIS_PORT           listen port (default 8080)
//   NAIS_HOST           listen address (default 127.0.0.1; a container passes 0.0.0.0)
//   NAIS_STATIC_DIR     built web client (default <app path>/out/server-client)
//   NAIS_ALLOWED_HOSTS  comma-separated Host values to accept (default: any)
//   NAIS_UPLOAD_LIMIT_MB  largest file the client may upload for an open dialog (default 2048)

export interface ServerConfig {
  port: number
  host: string
  staticDir: string
  allowedHosts: string[] | null
  uploadLimit: number
}

export function readServerConfig(env: NodeJS.ProcessEnv, appPath: string): ServerConfig {
  const rawPort = env['NAIS_PORT']?.trim() || '8080'
  const port = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || port > 65535) {
    throw new Error(`NAIS_PORT must be a port number (0-65535), got '${rawPort}'`)
  }
  const staticDir = env['NAIS_STATIC_DIR']?.trim()
  const rawUploadMb =
    env['NAIS_UPLOAD_LIMIT_MB']?.trim() || String(DEFAULT_UPLOAD_LIMIT / (1024 * 1024))
  const uploadMb = Number(rawUploadMb)
  if (!/^\d+$/.test(rawUploadMb) || uploadMb < 1) {
    throw new Error(
      `NAIS_UPLOAD_LIMIT_MB must be a whole number of megabytes, got '${rawUploadMb}'`
    )
  }
  return {
    port,
    host: env['NAIS_HOST']?.trim() || '127.0.0.1',
    staticDir: staticDir ? resolve(staticDir) : join(appPath, 'out', 'server-client'),
    allowedHosts: parseAllowedHosts(env['NAIS_ALLOWED_HOSTS']),
    uploadLimit: uploadMb * 1024 * 1024
  }
}
