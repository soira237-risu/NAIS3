/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Install icons for the NAIS3 server's web client (PWA), rendered from the app icon
// src/renderer/src/assets/nais3-icon.svg with sharp. The PNGs are committed under
// src/renderer/src/server-client/pwa/, which vite.server-client.config.ts publishes as the site
// root. Run `node scripts/generate-pwa-icons.mjs` after the app icon changes;
// tests/server-pwa.test.ts fails while the committed files differ from a fresh render.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import sharp from 'sharp'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const ICON_SOURCE = resolve(ROOT, 'src/renderer/src/assets/nais3-icon.svg')
export const PWA_DIR = resolve(ROOT, 'src/renderer/src/server-client/pwa')

/**
 * `rounded`: the app icon as drawn (rounded tile with a transparent margin), for browsers and
 * desktops that show the icon as is. `full-bleed`: the same tile filling the whole square, for
 * launchers that cut their own shape (maskable) and for iOS, which rounds the corners itself and
 * fills transparency with black. The glyph stays inside the maskable safe zone (a circle of 40%
 * of the size around the centre) at the tile's original proportions.
 */
export const PWA_ICONS = [
  { file: 'icons/icon-192.png', size: 192, variant: 'rounded' },
  { file: 'icons/icon-512.png', size: 512, variant: 'rounded' },
  { file: 'icons/icon-maskable-512.png', size: 512, variant: 'full-bleed' },
  { file: 'apple-touch-icon.png', size: 180, variant: 'full-bleed' }
]

const SVG_ROOT = /<svg width="100%" height="100%" viewBox="0 0 1366 1366"/
// The tile: 192..1384 × 148..1340 inside a group shifted by (-110, -46), so 82..1274 × 102..1294
const TILE_PATH = /<path d="M1384,446L1384,1042C[^"]*" style="fill:url\(#_Radial1\);"\/>/
const TILE_VIEWBOX = '82 102 1192 1192'
// A square past the tile on every side, so the edge pixels are fully covered by the gradient
const TILE_SQUARE =
  '<rect x="172" y="128" width="1232" height="1232" style="fill:url(#_Radial1);"/>'

/** The SVG to render for one icon; throws if the app icon no longer has the expected shape. */
export function iconSvg(source, variant, size) {
  if (!SVG_ROOT.test(source) || !TILE_PATH.test(source)) {
    throw new Error('nais3-icon.svg changed shape; update scripts/generate-pwa-icons.mjs')
  }
  if (variant === 'rounded') {
    return source.replace(SVG_ROOT, `<svg width="${size}" height="${size}" viewBox="0 0 1366 1366"`)
  }
  if (variant === 'full-bleed') {
    return source
      .replace(SVG_ROOT, `<svg width="${size}" height="${size}" viewBox="${TILE_VIEWBOX}"`)
      .replace(TILE_PATH, TILE_SQUARE)
  }
  throw new Error(`unknown icon variant ${variant}`)
}

/** PNG bytes of one icon, rendered at its exact size. */
export async function renderPwaIcon(icon, source) {
  const svg = iconSvg(source ?? (await readFile(ICON_SOURCE, 'utf8')), icon.variant, icon.size)
  return sharp(Buffer.from(svg))
    .resize(icon.size, icon.size)
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer()
}

async function main() {
  const source = await readFile(ICON_SOURCE, 'utf8')
  for (const icon of PWA_ICONS) {
    const target = resolve(PWA_DIR, icon.file)
    await mkdir(dirname(target), { recursive: true })
    const png = await renderPwaIcon(icon, source)
    await writeFile(target, png)
    console.log(`${icon.file}: ${icon.size}x${icon.size}, ${png.length} bytes`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
