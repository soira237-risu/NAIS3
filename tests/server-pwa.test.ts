import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getThemePreset } from '../src/renderer/src/lib/theme-presets'
import { transformServerClientHtml } from '../vite.server-client.config'
import {
  iconSvg,
  ICON_SOURCE,
  PWA_DIR,
  PWA_ICONS,
  renderPwaIcon
} from '../scripts/generate-pwa-icons.mjs'

// The server web client's install (PWA) files: the committed manifest and icons in
// src/renderer/src/server-client/pwa, the head tags vite.server-client.config.ts injects, and how
// the server sends them.

type ManifestIcon = { src: string; sizes: string; type: string; purpose: string }
type Manifest = Record<string, unknown> & { icons: ManifestIcon[] }

const manifest = JSON.parse(readFileSync(join(PWA_DIR, 'manifest.webmanifest'), 'utf8')) as Manifest
const pwaFile = (src: string): string => join(PWA_DIR, ...src.replace(/^\//, '').split('/'))

async function pixels(file: string): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

describe('pwa: manifest', () => {
  it('describes a standalone app at the site root', () => {
    expect(manifest).toMatchObject({
      id: '/',
      name: 'NAIS3',
      short_name: 'NAIS3',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      lang: 'ko'
    })
  })

  it("uses the default dark theme's paper for the theme and splash colours", () => {
    const paper = getThemePreset('nais3').dark?.neutral
    expect(paper).toBe('#0f0f10')
    expect(manifest['theme_color']).toBe(paper)
    expect(manifest['background_color']).toBe(paper)
    // The static dark theme in main.css agrees, so the first paint matches the splash
    const css = readFileSync(join('src', 'renderer', 'src', 'assets', 'main.css'), 'utf8')
    const dark = css.slice(css.indexOf("[data-theme='dark'] {"))
    expect(dark).toMatch(new RegExp(`--paper:\\s*${paper};`))
  })

  it('lists 192 and 512 icons for any use and a 512 maskable icon, each a PNG of that size', async () => {
    const kinds = manifest.icons.map((icon) => `${icon.purpose} ${icon.sizes}`)
    expect(kinds).toEqual(
      expect.arrayContaining(['any 192x192', 'any 512x512', 'maskable 512x512'])
    )
    for (const icon of manifest.icons) {
      expect(icon.type).toBe('image/png')
      const file = pwaFile(icon.src)
      expect(existsSync(file), icon.src).toBe(true)
      const meta = await sharp(file).metadata()
      expect(meta.format).toBe('png')
      expect(`${meta.width}x${meta.height}`).toBe(icon.sizes)
    }
  })
})

describe('pwa: icons', () => {
  it('generates every manifest icon plus a 180px apple-touch-icon', () => {
    const generated = PWA_ICONS.map((icon) => `/${icon.file}`)
    expect(generated).toEqual(expect.arrayContaining(manifest.icons.map((icon) => icon.src)))
    expect(PWA_ICONS).toContainEqual({
      file: 'apple-touch-icon.png',
      size: 180,
      variant: 'full-bleed'
    })
    for (const icon of manifest.icons) {
      const entry = PWA_ICONS.find((generatedIcon) => `/${generatedIcon.file}` === icon.src)
      expect(entry?.variant).toBe(icon.purpose === 'maskable' ? 'full-bleed' : 'rounded')
    }
  })

  it('keeps the rounded tile with transparent corners for icons shown as they are', async () => {
    for (const icon of PWA_ICONS.filter((entry) => entry.variant === 'rounded')) {
      const { data, width } = await pixels(join(PWA_DIR, icon.file))
      expect(data[3], `${icon.file} top-left alpha`).toBe(0)
      const centre = (Math.floor(width / 2) * width + Math.floor(width / 2)) * 4
      expect(data[centre + 3], `${icon.file} centre alpha`).toBe(255)
    }
  })

  it('fills the whole square for maskable and iOS icons, glyph inside the safe zone', async () => {
    for (const icon of PWA_ICONS.filter((entry) => entry.variant === 'full-bleed')) {
      const { data, width, height } = await pixels(join(PWA_DIR, icon.file))
      expect([width, height]).toEqual([icon.size, icon.size])
      let glyph = 0
      let farthest = 0
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4
          expect(data[i + 3]).toBe(255)
          // The glyph is near-white on a dark tile
          if (Math.min(data[i], data[i + 1], data[i + 2]) > 160) {
            glyph++
            farthest = Math.max(farthest, Math.hypot(x + 0.5 - width / 2, y + 0.5 - height / 2))
          }
        }
      }
      expect(glyph, icon.file).toBeGreaterThan(icon.size * icon.size * 0.15)
      // Maskable safe zone: a circle with a radius of 40% of the icon size
      expect(farthest / icon.size, icon.file).toBeLessThanOrEqual(0.4)
    }
  })

  it('matches a fresh render of the app icon (run scripts/generate-pwa-icons.mjs if not)', async () => {
    const source = readFileSync(ICON_SOURCE, 'utf8')
    for (const icon of PWA_ICONS) {
      const fresh = await sharp(await renderPwaIcon(icon, source))
        .ensureAlpha()
        .raw()
        .toBuffer()
      const committed = await pixels(join(PWA_DIR, icon.file))
      expect(fresh.length, icon.file).toBe(committed.data.length)
      let worst = 0
      for (let i = 0; i < fresh.length; i++) {
        worst = Math.max(worst, Math.abs(fresh[i] - committed.data[i]))
      }
      // Room for rasterizer rounding between sharp builds, not for a different drawing
      expect(worst, icon.file).toBeLessThanOrEqual(8)
    }
  })

  it('refuses to render when the app icon no longer has the expected tile', () => {
    expect(() => iconSvg('<svg viewBox="0 0 10 10"></svg>', 'rounded', 192)).toThrow(
      /nais3-icon\.svg changed shape/
    )
    const source = readFileSync(ICON_SOURCE, 'utf8')
    expect(() => iconSvg(source, 'round', 192)).toThrow(/unknown icon variant/)
    const fullBleed = iconSvg(source, 'full-bleed', 180)
    expect(fullBleed).toContain('width="180" height="180" viewBox="82 102 1192 1192"')
    expect(fullBleed).not.toContain('M1384,446')
  })
})

describe('pwa: html', () => {
  const html = readFileSync(join('src', 'renderer', 'index.html'), 'utf8')

  it('adds the manifest, theme colour, install metas and apple-touch-icon to the page head', () => {
    const out = transformServerClientHtml(html, '#0f0f10')
    const head = out.slice(0, out.indexOf('</head>'))
    for (const tag of [
      '<link rel="manifest" href="/manifest.webmanifest" />',
      '<meta name="theme-color" content="#0f0f10" />',
      '<meta name="mobile-web-app-capable" content="yes" />',
      '<meta name="apple-mobile-web-app-capable" content="yes" />',
      '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
      '<meta name="apple-mobile-web-app-title" content="NAIS3" />',
      '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />',
      '<link rel="icon" type="image/png" href="../../resources/icon.png" />'
    ]) {
      expect(head).toContain(tag)
    }
    // Every head link points at a file that the build publishes
    expect(existsSync(pwaFile('/manifest.webmanifest'))).toBe(true)
    expect(existsSync(pwaFile('/apple-touch-icon.png'))).toBe(true)
  })

  it('replaces the desktop CSP with one that allows the same-origin manifest', () => {
    const out = transformServerClientHtml(html, '#0f0f10')
    const policies = [...out.matchAll(/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/g)]
    expect(policies).toHaveLength(1)
    const policy = policies[0][1]
    expect(policy).toContain("manifest-src 'self'")
    expect(policy).toContain("img-src 'self' data: blob:")
    expect(policy).not.toContain('nais-image:')
  })

  it('leaves the shared index.html without install tags (Electron and the dev browser build)', () => {
    expect(html).not.toContain('rel="manifest"')
    expect(html).not.toContain('theme-color')
    expect(html).not.toContain('apple-touch-icon')
  })

  it('fails loudly when the CSP meta moved', () => {
    expect(() => transformServerClientHtml('<html><head></head></html>', '#0f0f10')).toThrow(
      /Content-Security-Policy meta not found/
    )
  })
})

describe('pwa: served by the NAIS3 server', () => {
  let close: (() => Promise<void>) | null = null
  afterEach(async () => {
    await close?.()
    close = null
  })

  it('sends the manifest and icons with their content types, revalidated on every load', async () => {
    vi.resetModules()
    const http = await import('../src/server/http/server')
    const server = http.createNaisHttpServer({ staticDir: PWA_DIR, allowedHosts: null })
    close = () => server.close()
    const { port } = await server.listen(0, '127.0.0.1')
    const base = `http://127.0.0.1:${port}`

    const res = await fetch(`${base}/manifest.webmanifest`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(await res.json()).toEqual(manifest)

    for (const src of [...manifest.icons.map((icon) => icon.src), '/apple-touch-icon.png']) {
      const icon = await fetch(`${base}${src}`)
      expect(icon.status, src).toBe(200)
      expect(icon.headers.get('content-type'), src).toBe('image/png')
      expect(icon.headers.get('cache-control'), src).toBe('no-cache')
      const body = Buffer.from(await icon.arrayBuffer())
      expect(body.equals(readFileSync(pwaFile(src))), src).toBe(true)
    }
  })
})
