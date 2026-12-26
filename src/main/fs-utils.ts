import { unlinkSync } from 'fs'

/**
 * Deletes a file and ignores every failure: a file that is already gone, or one that Windows
 * keeps locked (EPERM/EBUSY), must not stop the caller. rmSync's `force` only covers the first
 */
export function unlinkQuietly(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    // 무시
  }
}

/** Replaces the characters a file name cannot hold (on Windows too) with `_`. It does not trim */
export function sanitizeFileName(name: string): string {
  return name.replace(/[/\\:*?"<>|]/g, '_')
}
