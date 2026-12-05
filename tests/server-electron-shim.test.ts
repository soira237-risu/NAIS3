import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Shim = typeof import('../src/server/electron-shim')
type Hub = typeof import('../src/server/electron-shim/hub')

const workDir = mkdtempSync(join(tmpdir(), 'nais3-shim-test-'))

async function loadShim(): Promise<{ shim: Shim; hub: Hub }> {
  vi.resetModules()
  const shim = await import('../src/server/electron-shim')
  const hub = await import('../src/server/electron-shim/hub')
  return { shim, hub }
}

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

describe('server electron shim: ipcMain and the channel table', () => {
  it('registers handlers and invokes them with the event first, as Electron does', async () => {
    const { shim, hub } = await loadShim()
    shim.ipcMain.handle('test:echo', (event, req) => ({ req, hasSender: Boolean(event.sender) }))

    expect(hub.listChannels()).toEqual(['test:echo'])
    expect(hub.getHandler('test:echo')).toBeTypeOf('function')
    await expect(hub.invoke('test:echo', [{ value: 1 }])).resolves.toEqual({
      req: { value: 1 },
      hasSender: true
    })
  })

  it('rejects a second handler for the same channel and unknown channels', async () => {
    const { shim, hub } = await loadShim()
    shim.ipcMain.handle('test:once', () => 1)
    expect(() => shim.ipcMain.handle('test:once', () => 2)).toThrow(/second handler/)
    await expect(hub.invoke('test:missing', [])).rejects.toBeInstanceOf(hub.UnknownChannelError)
  })

  it('reports the table as registered after the registering turn ends', async () => {
    const { shim, hub } = await loadShim()
    let registered = false
    void hub.whenHandlersRegistered().then(() => {
      registered = true
    })
    shim.ipcMain.handle('test:a', () => null)
    shim.ipcMain.handle('test:b', () => null)
    await Promise.resolve()
    expect(registered).toBe(false)
    await hub.whenHandlersRegistered()
    expect(hub.listChannels()).toEqual(['test:a', 'test:b'])
  })
})

describe('server electron shim: windows and events', () => {
  it('sends events from the window list to every broadcast subscriber', async () => {
    const { shim, hub } = await loadShim()
    const first: unknown[] = []
    const second: unknown[] = []
    hub.onBroadcast((channel, args) => first.push([channel, ...args]))
    const unsubscribe = hub.onBroadcast((channel, args) => second.push([channel, ...args]))

    for (const win of shim.BrowserWindow.getAllWindows()) {
      win.webContents.send('queue:changed', { pending: 0 })
    }
    unsubscribe()
    shim.BrowserWindow.getFocusedWindow()?.webContents.send('anlas:balance', { anlas: 1 })

    expect(first).toEqual([
      ['queue:changed', { pending: 0 }],
      ['anlas:balance', { anlas: 1 }]
    ])
    expect(second).toEqual([['queue:changed', { pending: 0 }]])
  })

  it('routes event.sender to the caller only', async () => {
    const { shim, hub } = await loadShim()
    const broadcastSeen: string[] = []
    const callerSeen: string[] = []
    hub.onBroadcast((channel) => broadcastSeen.push(channel))
    shim.ipcMain.handle('test:progress', (event) => {
      event.sender.send('test:progress', 50)
      return 'done'
    })

    const sender = { send: (channel: string) => callerSeen.push(channel), isDestroyed: () => false }
    await expect(hub.invoke('test:progress', [], sender)).resolves.toBe('done')
    expect(callerSeen).toEqual(['test:progress'])
    expect(broadcastSeen).toEqual([])
  })

  it('keeps windows the main process constructs away from the clients', async () => {
    const { shim, hub } = await loadShim()
    const seen: string[] = []
    hub.onBroadcast((channel) => seen.push(channel))
    const own = new shim.BrowserWindow({ width: 100 })
    own.webContents.send('ignored')
    expect(shim.BrowserWindow.getAllWindows()).not.toContain(own)
    expect(seen).toEqual([])
    own.destroy()
    expect(own.isDestroyed()).toBe(true)
    // The clients window cannot be closed by the main process
    const clients = shim.BrowserWindow.getAllWindows()[0]
    clients.close()
    expect(clients.isDestroyed()).toBe(false)
  })
})

describe('server electron shim: app paths', () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
  })

  it('places userData, pictures and temp under NAIS_DATA_DIR', async () => {
    vi.stubEnv('NAIS_DATA_DIR', workDir)
    const { shim } = await loadShim()
    expect(shim.app.getPath('userData')).toBe(join(workDir, 'app'))
    expect(shim.app.getPath('pictures')).toBe(join(workDir, 'pictures'))
    expect(shim.app.getPath('temp')).toBe(join(workDir, 'tmp'))
    expect(() => shim.app.getPath('downloads')).toThrow(/not available/)
  })

  it('refuses to guess a data directory', async () => {
    vi.stubEnv('NAIS_DATA_DIR', '')
    const { shim } = await loadShim()
    expect(() => shim.app.getPath('userData')).toThrow(/NAIS_DATA_DIR/)
  })

  it('reads the version from package.json under the app path', async () => {
    vi.stubEnv('NAIS_APP_PATH', workDir)
    writeFileSync(join(workDir, 'package.json'), JSON.stringify({ version: '9.8.7' }))
    const { shim } = await loadShim()
    expect(shim.app.getAppPath()).toBe(workDir)
    expect(shim.app.getVersion()).toBe('9.8.7')
    expect(shim.app.isPackaged).toBe(false)
  })
})

describe('server electron shim: safeStorage', () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
  })

  it('is unavailable without NAIS_SECRET_KEY, so the main process keeps its plaintext fallback', async () => {
    vi.stubEnv('NAIS_SECRET_KEY', '')
    const { shim } = await loadShim()
    expect(shim.safeStorage.isEncryptionAvailable()).toBe(false)
    expect(() => shim.safeStorage.encryptString('x')).toThrow()
  })

  it('round-trips with the key and fails with a different key', async () => {
    vi.stubEnv('NAIS_SECRET_KEY', 'first key')
    const { shim } = await loadShim()
    const sealed = shim.safeStorage.encryptString('pst-token')
    // The main process recognises 'v1x' values as encrypted (locked, not corrupt, without the key)
    expect(sealed.subarray(0, 3).toString('latin1')).toMatch(/^v1\d$/)
    expect(sealed.toString('utf-8')).not.toContain('pst-token')
    expect(shim.safeStorage.decryptString(sealed)).toBe('pst-token')

    vi.stubEnv('NAIS_SECRET_KEY', 'second key')
    expect(() => shim.safeStorage.decryptString(sealed)).toThrow()
    expect(() => shim.safeStorage.decryptString(Buffer.from('plain'))).toThrow()
  })
})

describe('server electron shim: protocol and net.fetch', () => {
  it('stores protocol handlers for the transport layer', async () => {
    const { shim, hub } = await loadShim()
    shim.protocol.registerSchemesAsPrivileged([{ scheme: 'nais-image' }])
    shim.protocol.handle('nais-image', () => new Response('ok'))
    expect(hub.listPrivilegedSchemes()).toEqual(['nais-image'])
    expect(hub.listProtocolSchemes()).toEqual(['nais-image'])
    const response = await hub.getProtocolHandler('nais-image')!(
      new Request('nais-image://local/?path=x')
    )
    await expect(response.text()).resolves.toBe('ok')
    expect(() => shim.protocol.handle('nais-image', () => new Response())).toThrow()
  })

  it('serves file URLs with a content type and byte ranges', async () => {
    const { shim } = await loadShim()
    const file = join(workDir, 'image.png')
    writeFileSync(file, Buffer.from('0123456789'))
    const url = pathToFileURL(file).toString()

    const full = await shim.net.fetch(url)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('image/png')
    expect(full.headers.get('content-length')).toBe('10')
    await expect(full.text()).resolves.toBe('0123456789')

    const part = await shim.net.fetch(url, { headers: { range: 'bytes=2-4' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10')
    await expect(part.text()).resolves.toBe('234')

    const suffix = await shim.net.fetch(url, { headers: { range: 'bytes=-3' } })
    await expect(suffix.text()).resolves.toBe('789')

    const outOfRange = await shim.net.fetch(url, { headers: { range: 'bytes=20-' } })
    expect(outOfRange.status).toBe(416)

    const missing = await shim.net.fetch(pathToFileURL(join(workDir, 'missing.png')).toString())
    expect(missing.status).toBe(404)
  })

  it('validates file URLs with an ETag that changes when the file changes', async () => {
    const { shim } = await loadShim()
    const net = await import('../src/server/electron-shim/net')
    const file = join(workDir, 'etag.png')
    writeFileSync(file, Buffer.from('first'))
    utimesSync(file, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
    const url = pathToFileURL(file).toString()

    const full = await shim.net.fetch(url)
    const etag = full.headers.get('etag')
    expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)
    expect(full.headers.get('last-modified')).toBe('Thu, 01 Jan 2026 00:00:00 GMT')
    await expect(full.text()).resolves.toBe('first')

    // Same bytes: 304 without a body, whatever form the validator list takes
    for (const header of [etag!, `W/${etag}`, `"other", ${etag}`, '*']) {
      const again = await shim.net.fetch(url, { headers: { 'if-none-match': header } })
      expect(again.status, header).toBe(304)
      expect(again.body, header).toBeNull()
      expect(again.headers.get('etag')).toBe(etag)
    }
    expect((await shim.net.fetch(url, { headers: { 'if-none-match': '"other"' } })).status).toBe(
      200
    )

    // Rewritten in place: a new validator, so the old copy is not reused
    writeFileSync(file, Buffer.from('second!'))
    const changed = await shim.net.fetch(url, { headers: { 'if-none-match': etag! } })
    expect(changed.status).toBe(200)
    expect(changed.headers.get('etag')).not.toBe(etag)
    await expect(changed.text()).resolves.toBe('second!')

    expect(net.etagMatches(null, etag!)).toBe(false)
    expect(net.etagMatches('', etag!)).toBe(false)
    expect(net.fileEtag(255, 1000.9)).toBe('"ff-3e8"')
  })
})

describe('server electron shim: desktop-only APIs', () => {
  it('answers file dialogs as cancelled and refuses the clipboard', async () => {
    const { shim } = await loadShim()
    await expect(shim.dialog.showOpenDialog()).resolves.toEqual({ canceled: true, filePaths: [] })
    await expect(shim.dialog.showSaveDialog()).resolves.toMatchObject({ canceled: true })
    await expect(shim.clipboard.write()).rejects.toThrow(/clipboard/)
    expect(shim.Notification.isSupported()).toBe(false)
  })
})
