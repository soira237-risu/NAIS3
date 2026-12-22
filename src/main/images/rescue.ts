import { t } from '../i18n'
import { rescueRoot, saveGeneratedImage, type SavedImage } from './storage'

/**
 * A finished image has already cost Anlas, so a save folder that cannot be written (unplugged
 * drive, lost permission, renamed share, full disk) must not throw it away — and must not let the
 * queue keep paying for images that have nowhere to go.
 */

/** The image could not be recorded at all. The queue stops: the next ones would be lost too */
export class ImageStorageError extends Error {
  readonly haltQueue = true
  readonly keepQueue = true

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ImageStorageError'
  }
}

function isFileError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).errno === 'number'
}

function isDatabaseError(error: unknown): error is Error {
  const code = (error as { code?: unknown } | null)?.code
  return error instanceof Error && typeof code === 'string' && code.startsWith('SQLITE_')
}

/** Turns a database failure into one that stops the queue; other errors pass through unchanged */
function storageError(error: unknown): unknown {
  return isDatabaseError(error)
    ? new ImageStorageError(t('ui.imageHistoryWriteFailedValue', error.message), { cause: error })
    : error
}

/** For saves that write no file (auto-save off) */
export async function haltingOnStorageError<T>(save: () => Promise<T>): Promise<T> {
  try {
    return await save()
  } catch (error) {
    throw storageError(error)
  }
}

/**
 * Saves to the user's folder, or to the app's own library when that folder cannot be written.
 * `haltReason` is set in the second case: the image is safe, but the queue should stop.
 */
export async function saveOrRescueImage(
  input: Parameters<typeof saveGeneratedImage>[0]
): Promise<{ saved: SavedImage; haltReason?: string }> {
  try {
    return { saved: await saveGeneratedImage(input) }
  } catch (error) {
    if (!isFileError(error)) throw storageError(error)
    console.error('Save folder is not writable, keeping the image in the app library:', error)
    try {
      const saved = await saveGeneratedImage({ ...input, directory: rescueRoot() })
      return { saved, haltReason: t('ui.saveFolderNotWritableValue', error.message) }
    } catch (rescueError) {
      const message = rescueError instanceof Error ? rescueError.message : String(rescueError)
      throw new ImageStorageError(t('ui.imageCouldNotBeSavedValue', message), {
        cause: rescueError
      })
    }
  }
}
