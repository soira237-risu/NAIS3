import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  createDialogScope,
  matchesFilters,
  runInDialogScope,
  showOpenDialog,
  showSaveDialog
} from '../src/server/electron-shim/dialog'
import { fileExtension, lastPathSegment, safeFileName } from '../src/server/file-names'
import { contentDisposition, exportZipName } from '../src/server/http/file-transfer'

// The shim's file dialogs answered from a per-request scope, and the file name rules that keep
// uploaded and saved names inside the server's temporary folders.

const workDir = mkdtempSync(join(tmpdir(), 'nais3-dialog-test-'))

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

describe('server file names', () => {
  it('keeps one readable segment with its extension', () => {
    expect(safeFileName('photo.PNG')).toBe('photo.PNG')
    expect(safeFileName('조각 목록.txt')).toBe('조각 목록.txt')
    expect(safeFileName('../../etc/passwd')).toBe('passwd')
    expect(safeFileName('C:\\Users\\a\\b.nais')).toBe('b.nais')
    expect(safeFileName('a<b>c:d"e|f?g*.txt')).toBe('a_b_c_d_e_f_g_.txt')
    expect(safeFileName('tab\tand\nnewline.txt')).toBe('tab_and_newline.txt')
    expect(safeFileName('trailing. . ')).toBe('trailing')
    expect(safeFileName('nul')).toBe('_nul')
    expect(safeFileName('COM1.json')).toBe('_COM1.json')
  })

  it('falls back for empty and dot-only names', () => {
    for (const name of ['', '.', '..', '...', '   ', 'dir/', 'a/..']) {
      expect(safeFileName(name)).toBe('file')
    }
    expect(safeFileName('', 'download')).toBe('download')
  })

  it('shortens long names to 180 bytes, keeping the extension and whole characters', () => {
    const long = safeFileName(`${'가'.repeat(100)}.webp`)
    expect(long.endsWith('.webp')).toBe(true)
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(180)
    expect(long).toBe(`${'가'.repeat(58)}.webp`)
  })

  it('reads extensions and last segments with either separator', () => {
    expect(fileExtension('a/b.Txt')).toBe('txt')
    expect(fileExtension('.hidden')).toBe('')
    expect(fileExtension('README')).toBe('')
    expect(lastPathSegment('a\\b/c.zip')).toBe('c.zip')
  })

  it('writes Content-Disposition with an ASCII fallback and the UTF-8 name', () => {
    expect(contentDisposition('nais3-scenes.json')).toBe(
      `attachment; filename="nais3-scenes.json"; filename*=UTF-8''nais3-scenes.json`
    )
    expect(contentDisposition('장면 "1".zip')).toBe(
      `attachment; filename="__ _1_.zip"; filename*=UTF-8''%EC%9E%A5%EB%A9%B4%20%221%22.zip`
    )
    expect(contentDisposition("it's (1).txt")).toBe(
      `attachment; filename="it's (1).txt"; filename*=UTF-8''it%27s%20%281%29.txt`
    )
  })

  it('names a library export zip after the shared prefix', () => {
    expect(exportZipName(['장면_001.png', '장면_002.webp', '장면_002-2.png'])).toBe('장면.zip')
    expect(exportZipName(['001.png', '002.png'])).toBe('nais3-library.zip')
    expect(exportZipName(['a_001.png', 'b_001.png'])).toBe('nais3-library.zip')
  })
})

describe('server dialogs', () => {
  it('cancels every dialog outside a request scope', async () => {
    expect(await showOpenDialog({}, { properties: ['openFile'] })).toEqual({
      canceled: true,
      filePaths: []
    })
    expect(await showSaveDialog({ defaultPath: 'a.txt' })).toEqual({ canceled: true, filePath: '' })
  })

  it('matches filters case-insensitively, with * and empty filters accepting all', () => {
    expect(matchesFilters('/x/a.PNG', [{ name: 'i', extensions: ['png', 'jpg'] }])).toBe(true)
    expect(matchesFilters('/x/a.gif', [{ name: 'i', extensions: ['png', 'jpg'] }])).toBe(false)
    expect(matchesFilters('/x/a', [{ name: 'i', extensions: ['png'] }])).toBe(false)
    expect(matchesFilters('/x/a.gif', [{ name: 'all', extensions: ['*'] }])).toBe(true)
    expect(matchesFilters('/x/a.gif', undefined)).toBe(true)
  })

  it('hands the scope files to the first open dialog only', async () => {
    expect.assertions(2)
    const scope = createDialogScope({ files: ['/up/a.txt', '/up/b.zip', '/up/c.png'] })
    await runInDialogScope(scope, async () => {
      const first = await showOpenDialog(
        {},
        { properties: ['openFile', 'multiSelections'], filters: [{ extensions: ['txt', 'zip'] }] }
      )
      expect(first).toEqual({ canceled: false, filePaths: ['/up/a.txt', '/up/b.zip'] })
      expect(await showOpenDialog({ properties: ['openFile'] })).toMatchObject({ canceled: true })
    })
  })

  it('answers folder picks only where the request allows an export folder', async () => {
    const saveDir = join(workDir, 'folders')
    const denied = createDialogScope({ saveDir, allowFolder: false, files: ['/up/a.png'] })
    await runInDialogScope(denied, async () => {
      expect(await showOpenDialog({ properties: ['openDirectory'] })).toEqual({
        canceled: true,
        filePaths: []
      })
    })
    const allowed = createDialogScope({ saveDir, allowFolder: true })
    await runInDialogScope(allowed, async () => {
      const result = await showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
      expect(result.canceled).toBe(false)
      expect(dirname(result.filePaths[0])).toBe(saveDir)
      expect(existsSync(result.filePaths[0])).toBe(true)
    })
    expect(allowed.folders).toHaveLength(1)
  })

  it('gives each save its own path inside the request folder, with a safe name', async () => {
    const saveDir = join(workDir, 'saves')
    const scope = createDialogScope({ saveDir })
    await runInDialogScope(scope, async () => {
      const a = await showSaveDialog({}, { defaultPath: '/var/data/app/../../../etc/x.json' })
      const b = await showSaveDialog({ defaultPath: 'x.json' })
      for (const result of [a, b]) {
        expect(result.canceled).toBe(false)
        expect(relative(saveDir, result.filePath).startsWith('..')).toBe(false)
        expect(result.filePath.endsWith('x.json')).toBe(true)
      }
      expect(a.filePath).not.toBe(b.filePath)
    })
    expect(scope.saved).toHaveLength(2)
  })

  it('keeps concurrent scopes apart across awaits', async () => {
    const scopeA = createDialogScope({ files: ['/up/a.txt'] })
    const scopeB = createDialogScope({ files: ['/up/b.txt'] })
    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))
    const run = (scope: typeof scopeA): Promise<string[]> =>
      runInDialogScope(scope, async () => {
        await tick()
        await tick()
        return (await showOpenDialog({ properties: ['openFile'] })).filePaths
      })
    const [a, b] = await Promise.all([run(scopeA), run(scopeB)])
    expect(a).toEqual(['/up/a.txt'])
    expect(b).toEqual(['/up/b.txt'])
  })
})
