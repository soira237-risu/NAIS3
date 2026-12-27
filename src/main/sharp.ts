import { createRequire } from 'node:module'
import type SharpModule from 'sharp'
import { loadSharp, shouldUseWasm } from './sharp-loader'

type Sharp = typeof SharpModule

let loaded: Sharp | undefined

/**
 * Required at runtime rather than imported, so the loader's hook is in place before sharp loads.
 * Loaded on first use, not at startup: libvips takes 40 ms to load natively and about 95 ms as
 * WebAssembly (Linux Electron), all of it before the window could be created.
 */
function load(): Sharp {
  loaded ??= loadSharp({
    load: createRequire(__filename),
    useWasm: shouldUseWasm(process.platform, process.versions)
  })
  return loaded
}

// Callers use `sharp(...)` and its static members (`sharp.versions`); both reach the real module
// (the target is only a callable placeholder; nothing is read from it)
const sharp = new Proxy((() => undefined) as unknown as Sharp, {
  apply: (_target, thisArg, args) => Reflect.apply(load(), thisArg, args),
  get: (_target, property) => Reflect.get(load(), property),
  has: (_target, property) => Reflect.has(load(), property)
})

export default sharp
