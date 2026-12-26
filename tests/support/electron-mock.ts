// The `electron` module for tests that run main-process code against a temp directory. vi.mock
// is hoisted above the imports, so a test loads this from its mock factory:
//   vi.mock('electron', () => import('./support/electron-mock').then((m) => m.electronMock('en-US')))
// and imports `environment` from here to point app.getPath() at its directory.

/** Every app.getPath() name answers this directory. */
export const environment = { directory: '' }

/** `locale` is app.getLocale(), which picks the language of a new database. */
export function electronMock(locale: string): Record<string, unknown> {
  return {
    app: { getPath: () => environment.directory, getLocale: () => locale },
    BrowserWindow: {},
    dialog: {},
    safeStorage: { isEncryptionAvailable: () => false }
  }
}
