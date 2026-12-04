import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileExtension, safeFileName } from '../file-names'

// File dialogs on the server. A browser cannot be asked to pick a file in the middle of a
// request, so the client picks first: it uploads the files, then invokes the channel with their
// ids. The transport runs that handler inside a dialog scope (AsyncLocalStorage, so two requests
// in flight never see each other's files), and the dialogs answer from the scope:
//
// - showOpenDialog returns the uploaded files (with their original names, so handlers that look
//   at the extension still work), filtered like the desktop dialog would filter them.
// - showSaveDialog returns a fresh path in the request's own folder; the transport turns what the
//   handler wrote there into a download.
// - A folder pick returns a fresh empty folder only where the transport allows it (exports that
//   it then zips); otherwise it is cancelled, e.g. choosing where generated images are stored.
//
// Without a scope, or without files for an open dialog, the dialog reports a cancel, which every
// handler already treats as "the user closed the dialog".

export interface DialogScope {
  /** Uploaded files offered to the next open dialog (absolute paths). */
  readonly files: readonly string[]
  /** Folder for save targets and export folders; null when the request did not ask to download. */
  readonly saveDir: string | null
  /** Whether a folder pick may be answered with an export folder. */
  readonly allowFolder: boolean
  /** Paths handed out by save dialogs, in order. */
  readonly saved: string[]
  /** Folders handed out by folder picks, in order. */
  readonly folders: string[]
  /** Set once an open dialog has received the files; a second one is cancelled. */
  filesTaken: boolean
}

export function createDialogScope(options: {
  files?: readonly string[]
  saveDir?: string | null
  allowFolder?: boolean
}): DialogScope {
  return {
    files: options.files ?? [],
    saveDir: options.saveDir ?? null,
    allowFolder: options.allowFolder ?? false,
    saved: [],
    folders: [],
    filesTaken: false
  }
}

const storage = new AsyncLocalStorage<DialogScope>()

/** Runs `fn` (and everything it awaits) with `scope` answering the file dialogs. */
export function runInDialogScope<T>(scope: DialogScope, fn: () => T): T {
  return storage.run(scope, fn)
}

export function currentDialogScope(): DialogScope | undefined {
  return storage.getStore()
}

interface FileFilter {
  name?: string
  extensions?: string[]
}

export interface OpenDialogOptions {
  title?: string
  defaultPath?: string
  filters?: FileFilter[]
  properties?: string[]
}

export interface SaveDialogOptions {
  title?: string
  defaultPath?: string
  filters?: FileFilter[]
}

/** Electron's dialog calls take an optional parent window first; the options are always last. */
function optionsOf<T>(args: unknown[]): T {
  const last = args[args.length - 1]
  return (last && typeof last === 'object' ? last : {}) as T
}

/** Whether a file passes the dialog's filters (no filters, or a `*` extension, accepts all). */
export function matchesFilters(path: string, filters: FileFilter[] | undefined): boolean {
  if (!filters || filters.length === 0) return true
  const extensions = filters.flatMap((filter) => filter.extensions ?? [])
  if (extensions.length === 0 || extensions.includes('*')) return true
  const ext = fileExtension(path)
  return extensions.some((allowed) => allowed.toLowerCase() === ext)
}

const cancelledOpen = (): { canceled: boolean; filePaths: string[] } => ({
  canceled: true,
  filePaths: []
})

export async function showOpenDialog(
  ...args: unknown[]
): Promise<{ canceled: boolean; filePaths: string[] }> {
  const options = optionsOf<OpenDialogOptions>(args)
  const scope = storage.getStore()
  if (!scope) return cancelledOpen()
  const properties = options.properties ?? []

  if (properties.includes('openDirectory')) {
    if (!scope.allowFolder || !scope.saveDir) return cancelledOpen()
    const folder = join(scope.saveDir, `folder-${scope.folders.length + 1}`)
    mkdirSync(folder, { recursive: true })
    scope.folders.push(folder)
    return { canceled: false, filePaths: [folder] }
  }

  if (scope.filesTaken || scope.files.length === 0) return cancelledOpen()
  scope.filesTaken = true
  let picked = scope.files.filter((file) => matchesFilters(file, options.filters))
  if (!properties.includes('multiSelections')) picked = picked.slice(0, 1)
  return picked.length > 0 ? { canceled: false, filePaths: picked } : cancelledOpen()
}

/** The suggested name, given the filter's extension when it has none (as the desktop dialog does). */
function saveName(options: SaveDialogOptions): string {
  let name = safeFileName(options.defaultPath ?? '', 'download')
  const ext = options.filters?.[0]?.extensions?.find((value) => value !== '*')
  if (ext && !fileExtension(name)) name = `${name}.${ext}`
  return name
}

export async function showSaveDialog(
  ...args: unknown[]
): Promise<{ canceled: boolean; filePath: string }> {
  const options = optionsOf<SaveDialogOptions>(args)
  const scope = storage.getStore()
  if (!scope?.saveDir) return { canceled: true, filePath: '' }
  // Each save gets its own folder, so two saves with the same suggested name stay apart
  const folder = join(scope.saveDir, `save-${scope.saved.length + 1}`)
  mkdirSync(folder, { recursive: true })
  const filePath = join(folder, saveName(options))
  scope.saved.push(filePath)
  return { canceled: false, filePath }
}
