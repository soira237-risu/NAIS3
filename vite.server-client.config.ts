import { resolve } from 'path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Web client for the NAIS3 server (src/server): the unmodified renderer with window.nais backed
// by HTTP (src/renderer/src/server-client). `vite build` writes out/server-client/, which the
// server serves; `vite` (dev, port 5273) proxies the API to a running server (default port 8585,
// NAIS_DEV_SERVER_URL to change).

const serverUrl = process.env['NAIS_DEV_SERVER_URL'] ?? 'http://127.0.0.1:8585'

// Same policy as the desktop page, except images and API calls come from this origin
// (/media replaces nais-image:), and nothing else may be framed, embedded or posted to
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ')

const CSP_META = /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*"\s*\/?>/

/**
 * Adapts src/renderer/index.html for the browser: replaces the desktop CSP (fails loudly if
 * upstream moved it) and adds the app icon as the favicon, which browsers otherwise request as a
 * missing /favicon.ico. The icon path is resolved and hashed by Vite like any HTML asset.
 */
function serverClientHtml(): Plugin {
  return {
    name: 'nais-server-client:html',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!CSP_META.test(html)) {
          throw new Error(
            'index.html: Content-Security-Policy meta not found; update serverClientHtml()'
          )
        }
        return html.replace(
          CSP_META,
          `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />\n` +
            '    <link rel="icon" type="image/png" href="../../resources/icon.png" />'
        )
      }
    }
  }
}

export default defineConfig({
  root: resolve('src/renderer'),
  resolve: {
    alias: {
      '@renderer': resolve('src/renderer/src'),
      '@shared': resolve('src/shared')
    }
  },
  // Selects the server window.nais in main.tsx and /media URLs in imageUrl()
  define: {
    'import.meta.env.VITE_NAIS_RUNTIME': JSON.stringify('server')
  },
  plugins: [serverClientHtml(), react(), tailwindcss()],
  build: {
    outDir: resolve('out/server-client'),
    emptyOutDir: true
  },
  server: {
    host: '127.0.0.1',
    port: 5273,
    strictPort: true,
    proxy: {
      '/api': { target: serverUrl },
      '/media': { target: serverUrl },
      '/healthz': { target: serverUrl }
    }
  }
})
