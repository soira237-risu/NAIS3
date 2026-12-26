/** 라이브러리·씬 카드 그리드 공용 — 열 수·카드 비율·편집 모드 선택 */

export type CardOrientation = 'portrait' | 'landscape' | 'square'

export interface GridSelectionActions {
  setColumns: (n: number) => void
  setCardOrientation: (o: CardOrientation) => void
  setEditMode: (v: boolean) => void
  toggleSelected: (id: number) => void
  /** 쉬프트 클릭 — 마지막으로 클릭한 카드와 이 카드 사이(양끝 포함)를 모두 선택 */
  rangeSelect: (id: number) => void
  selectAll: () => void
  clearSelection: () => void
}

interface GridSelectionSlice {
  columns: number
  cardOrientation: CardOrientation
  editMode: boolean
  selection: Set<number>
}

/**
 * key는 카드가 든 배열 ('images' | 'scenes'), storage는 열 수·카드 비율을 저장하는 localStorage 키.
 * anchor는 쉬프트 범위 선택 기준점 — 스토어가 필터·스택 전환 때도 비우므로 스토어 쪽에 둔다.
 */
export function gridSelectionActions<K extends string>(
  key: K,
  storage: { columns: string; orientation: string },
  anchor: { current: number | null },
  set: (partial: Partial<GridSelectionSlice>) => void,
  get: () => GridSelectionSlice & Record<K, { id: number }[]> & GridSelectionActions
): GridSelectionActions {
  return {
    setColumns: (columns) => {
      set({ columns })
      localStorage.setItem(storage.columns, String(columns))
    },
    setCardOrientation: (cardOrientation) => {
      set({ cardOrientation })
      localStorage.setItem(storage.orientation, cardOrientation)
    },
    setEditMode: (editMode) => {
      anchor.current = null
      set({ editMode, selection: new Set() })
    },
    toggleSelected: (id) => {
      const next = new Set(get().selection)
      next.has(id) ? next.delete(id) : next.add(id)
      anchor.current = id
      set({ selection: next })
    },
    rangeSelect: (id) => {
      const cards = get()[key]
      const from = cards.findIndex((c) => c.id === anchor.current)
      const to = cards.findIndex((c) => c.id === id)
      if (from === -1 || to === -1) {
        get().toggleSelected(id)
        return
      }
      const next = new Set(get().selection)
      for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(cards[i].id)
      // 앵커는 유지 — 파일탐색기처럼 연속 쉬프트 클릭이 같은 기준점에서 범위를 다시 잡는다
      set({ selection: next })
    },
    selectAll: () => set({ selection: new Set(get()[key].map((c) => c.id)) }),
    clearSelection: () => set({ selection: new Set() })
  }
}
