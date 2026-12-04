// Copies the packages the server bundle loads at runtime (the ones vite.server.config.ts leaves
// external) out of an installed node_modules into a flat node_modules for the Docker image.
//
//   node deploy/collect-runtime-deps.mjs <project dir> <output dir>
//
// Starts from ROOTS and follows `dependencies` and the `optionalDependencies` that the install
// put on disk (sharp's platform packages: @img/sharp-linux-x64 and @img/sharp-libvips-linux-x64
// on x64 glibc). Everything is copied from the frozen-lockfile install, so versions match
// pnpm-lock.yaml. Fails if a required package is missing or two versions of one package are
// needed, since a flat node_modules could not hold both.
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

const [projectDir, outputDir] = process.argv.slice(2)
if (!projectDir || !outputDir) {
  console.error('usage: node collect-runtime-deps.mjs <project dir> <output dir>')
  process.exit(2)
}

// The bundle's externals that it actually loads. @img/sharp-wasm32 is left out: sharp loads its
// native build on plain Node (src/main/sharp-loader.ts uses WebAssembly only under Electron).
const ROOTS = ['better-sqlite3', 'sharp']

// Declared dependencies that are only needed to compile a native module from source
const BUILD_ONLY = new Set(['node-addon-api'])

// better-sqlite3 ships N-API binaries for every platform plus the SQLite and C++ sources;
// at runtime it loads only prebuilds/<platform>-<arch>.node (lib/binding.js). A build/ left by
// a local source build is dropped too, so the prebuilt binary is the only one in the image.
const libc =
  process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
    ? 'musl'
    : ''
const prebuild = `prebuilds/${process.platform}${libc}-${process.arch}.node`
const under = (path, dir) => path === dir || path.startsWith(`${dir}/`)
const PRUNE = {
  'better-sqlite3': (path) =>
    path === 'binding.gyp' ||
    under(path, 'build') ||
    under(path, 'deps') ||
    under(path, 'src') ||
    (path.startsWith('prebuilds/') && path !== prebuild)
}

function readManifest(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
}

/** Node's lookup: node_modules/<name> in the requiring package's directory and its parents. */
function findPackage(name, fromDir) {
  let dir = fromDir
  for (;;) {
    const candidate = join(dir, 'node_modules', ...name.split('/'))
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

const root = realpathSync(projectDir)
const modulesOut = join(outputDir, 'node_modules')
rmSync(modulesOut, { recursive: true, force: true })
mkdirSync(modulesOut, { recursive: true })

const copied = new Map() // name -> { version, dir }
const queue = ROOTS.map((name) => ({ name, from: root, optional: false, by: 'server bundle' }))

while (queue.length > 0) {
  const { name, from, optional, by } = queue.shift()
  if (BUILD_ONLY.has(name)) continue
  const dir = findPackage(name, from)
  if (!dir) {
    if (optional) continue
    throw new Error(`${name} (required by ${by}) is not installed`)
  }
  const manifest = readManifest(dir)
  const seen = copied.get(name)
  if (seen) {
    if (seen.version !== manifest.version) {
      throw new Error(
        `${name} is needed in two versions (${seen.version}, ${manifest.version}); ` +
          'a flat node_modules cannot hold both'
      )
    }
    continue
  }
  copied.set(name, { version: manifest.version, dir })

  const prune = PRUNE[name]
  cpSync(dir, join(modulesOut, ...name.split('/')), {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const path = relative(dir, src).split(sep).join('/')
      if (path === '') return true
      // Dependencies are collected separately from their own resolved location
      if (under(path, 'node_modules')) return false
      return !prune?.(path)
    }
  })

  for (const dep of Object.keys(manifest.dependencies ?? {})) {
    queue.push({ name: dep, from: dir, optional: false, by: `${name}@${manifest.version}` })
  }
  for (const dep of Object.keys(manifest.optionalDependencies ?? {})) {
    queue.push({ name: dep, from: dir, optional: true, by: `${name}@${manifest.version}` })
  }
}

if (PRUNE['better-sqlite3'] && !existsSync(join(modulesOut, 'better-sqlite3', ...prebuild.split('/')))) {
  throw new Error(`better-sqlite3 has no ${prebuild}; this platform needs a source build`)
}

for (const [name, { version }] of [...copied].sort(([a], [b]) => a.localeCompare(b))) {
  console.log(`runtime dependency: ${name}@${version}`)
}
