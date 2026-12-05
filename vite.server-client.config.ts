import { readFileSync } from 'fs'
import { resolve } from 'path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { precompressDir } from './src/server/http/compression'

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
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ')

const CSP_META = /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*"\s*\/?>/

// Installable web app (PWA): the manifest and icons in this folder are published at the site root
// (publicDir below); scripts/generate-pwa-icons.mjs renders the icons from the app icon. There is
// no service worker: nothing is cached for offline use, and Chrome no longer needs one to offer
// installation.
const PWA_DIR = resolve('src/renderer/src/server-client/pwa')

/**
 * Head tags for the installed app. The browser chrome takes the manifest's theme colour (the
 * default dark theme's paper). On iOS the status bar is drawn over the page, whose root already
 * pads the safe-area insets (App.tsx).
 */
function pwaHead(themeColor: string): string[] {
  return [
    '<link rel="manifest" href="/manifest.webmanifest" />',
    `<meta name="theme-color" content="${themeColor}" />`,
    '<meta name="mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-title" content="NAIS3" />',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />'
  ]
}

/**
 * Adapts src/renderer/index.html for the browser: replaces the desktop CSP (fails loudly if
 * upstream moved it), adds the app icon as the favicon, which browsers otherwise request as a
 * missing /favicon.ico, and adds the install (PWA) tags. The favicon path is resolved and hashed
 * by Vite like any HTML asset; the PWA files are served unhashed from the public folder.
 */
export function transformServerClientHtml(html: string, themeColor: string): string {
  if (!CSP_META.test(html)) {
    throw new Error('index.html: Content-Security-Policy meta not found; update serverClientHtml()')
  }
  const head = [
    `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />`,
    '<link rel="icon" type="image/png" href="../../resources/icon.png" />',
    ...pwaHead(themeColor)
  ]
  return html.replace(CSP_META, head.join('\n    '))
}

function serverClientHtml(): Plugin {
  return {
    name: 'nais-server-client:html',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        const manifest = JSON.parse(readFileSync(resolve(PWA_DIR, 'manifest.webmanifest'), 'utf8'))
        return transformServerClientHtml(html, manifest.theme_color)
      }
    }
  }
}

/**
 * Writes brotli and gzip copies of the built text files (scripts, styles, html, manifest) next to
 * them; the server sends one when the browser accepts it (src/server/http/static-files.ts).
 */
function precompress(): Plugin {
  let outDir = ''
  return {
    name: 'nais-server-client:precompress',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir
    },
    closeBundle() {
      const result = precompressDir(outDir)
      const kb = (bytes: number): string => `${Math.round(bytes / 1024)} kB`
      this.info(
        `precompressed ${result.files} files: ${kb(result.originalBytes)} -> br ${kb(result.brotliBytes)}, gzip ${kb(result.gzipBytes)}`
      )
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
  plugins: [serverClientHtml(), react(), tailwindcss(), precompress()],
  publicDir: PWA_DIR,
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
