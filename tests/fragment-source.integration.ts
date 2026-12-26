import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../src/main/db'
import {
  createFragment,
  createFragmentFolder,
  fragmentSource,
  updateFragment
} from '../src/main/fragments/repo'
import { processWildcards } from '../src/main/fragments/processor'

const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getLocale: () => 'en-US' },
  BrowserWindow: {},
  dialog: {},
  safeStorage: { isEncryptionAvailable: () => false }
}))

describe('fragmentSource', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nais-fragment-source-'))
    environment.directory = root
    initDb()
    getDb().prepare('DELETE FROM fragments').run()
    getDb().prepare('DELETE FROM fragment_folders').run()
  })
  afterEach(() => {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  })

  it('resolves bare names and folder paths case-insensitively, without comments or blanks', () => {
    const folder = createFragmentFolder(' Hair ')
    createFragment('Color', folder, 'black hair\n\n# comment\n  blonde hair  ')
    const source = fragmentSource()
    expect(source.getLines('color')).toEqual(['black hair', 'blonde hair'])
    expect(source.getLines('hair/color')).toEqual(['black hair', 'blonde hair'])
    expect(source.getLines('missing')).toBeNull()
    expect(processWildcards('<HAIR / Color>, smile', source, () => 0)).toBe('black hair, smile')
  })

  it('lets the later fragment in list order win a shared path, as before', () => {
    const folder = createFragmentFolder('a')
    createFragment('a/b', null, 'by name')
    const second = createFragment('b', folder, 'by folder')
    expect(fragmentSource().getLines('a/b')).toEqual(['by folder'])
    getDb().prepare('UPDATE fragments SET sort_order = ? WHERE id = ?').run(-1, second)
    expect(fragmentSource().getLines('a/b')).toEqual(['by name'])
  })

  it('reads the current content for each new source', () => {
    const id = createFragment('pose', null, 'standing')
    expect(fragmentSource().getLines('pose')).toEqual(['standing'])
    updateFragment(id, { content: 'sitting\nlying' })
    expect(fragmentSource().getLines('pose')).toEqual(['sitting', 'lying'])
  })

  it('does not read the fragment table for a prompt without references', () => {
    createFragment('pose', null, 'standing')
    const prepare = vi.spyOn(getDb(), 'prepare')
    expect(processWildcards('1girl, <a|b>, (x/y)', fragmentSource(), () => 0)).toBe('1girl, a, x')
    expect(prepare).not.toHaveBeenCalled()
    prepare.mockRestore()
  })
})
