import type { HistoryItem } from '@shared/types'

export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
  )
}

/**
 * 다시 읽은 목록에서 내용이 그대로인 항목은 화면에 있던 객체를 쓴다. 그러면 memo된 카드는 바뀐 것만 다시
 * 그린다. 하나도 바뀌지 않았으면 목록도 있던 것을 돌려준다
 */
export function keepUnchanged<T extends { id: number }>(shown: T[], next: T[]): T[] {
  const byId = new Map(shown.map((item) => [item.id, item]))
  const merged = next.map((item) => {
    const old = byId.get(item.id)
    return old && sameValue(old, item) ? old : item
  })
  return merged.length === shown.length && merged.every((item, i) => item === shown[i])
    ? shown
    : merged
}

/**
 * 새 이미지가 생긴 뒤 다시 읽은 첫 쪽을 펼쳐 둔 히스토리에 잇는다. 늘어난 총 개수가 첫 쪽의 새 기록
 * 수와 다르거나(그사이 지워진 기록이 있다) 첫 쪽이 펼친 목록과 겹치지 않으면 null — 전부 다시 읽어야 한다
 */
export function joinHistoryHead(
  shown: { items: HistoryItem[]; total: number },
  page: { items: HistoryItem[]; total: number }
): HistoryItem[] | null {
  const last = page.items.at(-1)
  if (!last) return null
  const known = new Set(shown.items.map((item) => item.id))
  const added = page.items.filter((item) => !known.has(item.id)).length
  const overlap = shown.items.findIndex((item) => item.id === last.id) + 1
  if (overlap === 0 || overlap !== page.items.length - added) return null
  if (page.total - shown.total !== added) return null
  return keepUnchanged(shown.items, [...page.items, ...shown.items.slice(overlap)])
}
