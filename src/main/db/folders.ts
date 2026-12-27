import type { CharacterOrderEntry, ListFolder } from '../../shared/types'
import { getDb } from './index'

/**
 * 폴더 리스트 모델(캐릭터·조각·바이브·캐릭레퍼)의 공용 SQL. 폴더 테이블과 항목 테이블 이름만 다르다.
 * 테이블 이름은 코드 안의 상수만 받는다
 */
export function folderListRepo({ folders, items }: { folders: string; items: string }): {
  list(): ListFolder[]
  reorder(order: CharacterOrderEntry[]): void
  create(name: string): number
  rename(id: number, name: string): void
  setCollapsed(id: number, collapsed: boolean): void
  setColor(id: number, color: string | null): void
  remove(id: number): void
} {
  return {
    list(): ListFolder[] {
      return (
        getDb()
          .prepare(`SELECT id, name, collapsed, color FROM ${folders} ORDER BY sort_order`)
          .all() as { id: number; name: string; collapsed: number; color: string | null }[]
      ).map((f) => ({ id: f.id, name: f.name, collapsed: f.collapsed === 1, color: f.color }))
    },

    /**
     * 리스트 전체 순서 반영. 항목의 폴더 소속은 "직전에 나온 폴더 행"으로 파생된다
     * (첫 폴더 행보다 위의 항목 = 미분류). 트랜잭션으로 원자 적용.
     */
    reorder(order: CharacterOrderEntry[]): void {
      const db = getDb()
      const setFolder = db.prepare(`UPDATE ${folders} SET sort_order = ? WHERE id = ?`)
      const setItem = db.prepare(`UPDATE ${items} SET sort_order = ?, folder_id = ? WHERE id = ?`)
      db.transaction(() => {
        let currentFolder: number | null = null
        order.forEach((entry, i) => {
          if (entry.type === 'folder') {
            currentFolder = entry.id
            setFolder.run(i, entry.id)
          } else {
            setItem.run(i, currentFolder, entry.id)
          }
        })
      })()
    },

    create(name: string): number {
      const db = getDb()
      const max = db.prepare(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM ${folders}`).get() as {
        m: number
      }
      return Number(
        db.prepare(`INSERT INTO ${folders} (name, sort_order) VALUES (?, ?)`).run(name, max.m + 1)
          .lastInsertRowid
      )
    },

    rename(id: number, name: string): void {
      getDb().prepare(`UPDATE ${folders} SET name = ? WHERE id = ?`).run(name, id)
    },

    setCollapsed(id: number, collapsed: boolean): void {
      getDb()
        .prepare(`UPDATE ${folders} SET collapsed = ? WHERE id = ?`)
        .run(collapsed ? 1 : 0, id)
    },

    setColor(id: number, color: string | null): void {
      getDb().prepare(`UPDATE ${folders} SET color = ? WHERE id = ?`).run(color, id)
    },

    /** 폴더를 지우고 안의 항목은 미분류로 옮긴다 */
    remove(id: number): void {
      const db = getDb()
      db.transaction(() => {
        db.prepare(`UPDATE ${items} SET folder_id = NULL WHERE folder_id = ?`).run(id)
        db.prepare(`DELETE FROM ${folders} WHERE id = ?`).run(id)
      })()
    }
  }
}
