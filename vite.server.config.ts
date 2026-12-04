import { basename, relative, resolve } from 'path'
import { defineConfig, type Plugin } from 'vite'

// Server bundle: the unmodified main process (src/main/**) behind src/server/main.ts, with
// `electron` and the packages that require it replaced by the shim. Every output file is written
// flat into out/server/, so `__dirname` is the same directory for the entry, its chunks and the
// workers.

const outDir = resolve('out/server')

const MODULE_PATH = '?modulePath'
const ASSET = '?asset'

/**
 * electron-vite's build-only imports, with the same meaning:
 * - `x?modulePath` builds x as its own entry and evaluates to its absolute output path.
 * - `x?asset` evaluates to the absolute path of x, which is not copied: files under `resources/`
 *   stay where they are, relative to the output (out/server/../../resources).
 */
function electronViteImports(): Plugin {
  return {
    name: 'nais-server:electron-vite-imports',
    enforce: 'pre',
    async resolveId(source, importer) {
      for (const suffix of [MODULE_PATH, ASSET]) {
        if (!source.endsWith(suffix)) continue
        const resolved = await this.resolve(source.slice(0, -suffix.length), importer, {
          skipSelf: true
        })
        if (!resolved) return null
        return `${resolved.id}${suffix}`
      }
      return null
    },
    load(id) {
      if (id.endsWith(MODULE_PATH)) {
        const file = id.slice(0, -MODULE_PATH.length)
        const fileName = `${basename(file).replace(/\.[cm]?[jt]s$/, '')}.js`
        this.emitFile({ type: 'chunk', id: file, fileName })
        return `import { join } from 'node:path'\nexport default join(__dirname, ${JSON.stringify(fileName)})`
      }
      if (id.endsWith(ASSET)) {
        const file = id.slice(0, -ASSET.length)
        const fromOutput = relative(outDir, file).split('\\').join('/')
        return `import { join } from 'node:path'\nexport default join(__dirname, ${JSON.stringify(fromOutput)})`
      }
      return null
    }
  }
}

export default defineConfig({
  resolve: {
    alias: [
      { find: /^electron$/, replacement: resolve('src/server/electron-shim/index.ts') },
      { find: /^electron-updater$/, replacement: resolve('src/server/stubs/electron-updater.ts') },
      {
        find: /^@electron-toolkit\/utils$/,
        replacement: resolve('src/server/stubs/electron-toolkit-utils.ts')
      },
      { find: '@shared', replacement: resolve('src/shared') }
    ]
  },
  plugins: [electronViteImports()],
  // Bundle every dependency except the native ones, which are installed next to the bundle
  ssr: {
    noExternal: true,
    external: ['better-sqlite3', 'sharp', '@img/sharp-wasm32']
  },
  build: {
    ssr: true,
    outDir,
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    sourcemap: true,
    rollupOptions: {
      input: { index: resolve('src/server/main.ts') },
      external: [/^better-sqlite3(\/|$)/, /^sharp(\/|$)/, /^@img\//],
      output: {
        format: 'cjs',
        entryFileNames: '[name].js',
        chunkFileNames: '[name]-[hash].js'
      }
    }
  }
})
