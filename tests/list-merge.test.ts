import { describe, expect, it } from 'vitest'
import type { HistoryItem } from '../src/shared/types'
import { joinHistoryHead, keepUnchanged } from '../src/renderer/src/lib/list-merge'

const item = (id: number, extra: Partial<HistoryItem> = {}): HistoryItem =>
  ({ id, filePath: `/${id}.png`, thumbnailUrl: `t${id}`, seed: id, ...extra }) as HistoryItem
/** Newest first, as the server lists them */
const from = (newest: number, count: number): HistoryItem[] =>
  Array.from({ length: count }, (_, i) => item(newest - i))
const ids = (items: HistoryItem[] | null): number[] | undefined => items?.map((i) => i.id)

describe('keepUnchanged', () => {
  it('reuses the objects whose content is the same', () => {
    const shown = [
      { id: 1, name: 'a', reserves: { x: 1 } },
      { id: 2, name: 'b', reserves: {} }
    ]
    const next = keepUnchanged(shown, [
      { id: 2, name: 'b', reserves: {} },
      { id: 1, name: 'a', reserves: { x: 2 } }
    ])
    expect(next[0]).toBe(shown[1])
    expect(next[1]).not.toBe(shown[0])
    expect(next[1].reserves).toEqual({ x: 2 })
  })

  it('returns the same list when nothing changed', () => {
    const shown = [{ id: 1, tags: ['a', 'b'] }]
    expect(keepUnchanged(shown, [{ id: 1, tags: ['a', 'b'] }])).toBe(shown)
    expect(keepUnchanged(shown, [{ id: 1, tags: ['a'] }])).not.toBe(shown)
    expect(keepUnchanged(shown, [])).toEqual([])
  })
})

describe('joinHistoryHead', () => {
  const shown = { items: from(300, 200), total: 300 }

  it('puts the new images in front of the rows already shown', () => {
    const joined = joinHistoryHead(shown, { items: from(302, 60), total: 302 })
    expect(ids(joined)).toEqual(ids(from(302, 202)))
    expect(joined![5]).toBe(shown.items[3])
  })

  it('takes over a thumbnail that changed', () => {
    const page = from(301, 60)
    page[1] = item(300, { thumbnailUrl: 'new' })
    expect(joinHistoryHead(shown, { items: page, total: 301 })![1].thumbnailUrl).toBe('new')
  })

  it('gives up when a record was removed meanwhile', () => {
    // One added, one removed further down: the count says so
    expect(joinHistoryHead(shown, { items: from(301, 60), total: 300 })).toBeNull()
    // Removed inside the page
    const page = from(301, 61).filter((i) => i.id !== 290)
    expect(joinHistoryHead(shown, { items: page, total: 300 })).toBeNull()
    // Removed inside the page while the same number was added
    expect(joinHistoryHead(shown, { items: page, total: 301 })).toBeNull()
  })

  it('gives up when the page does not reach the rows shown', () => {
    expect(joinHistoryHead(shown, { items: from(400, 60), total: 400 })).toBeNull()
    expect(joinHistoryHead(shown, { items: [], total: 0 })).toBeNull()
  })
})
