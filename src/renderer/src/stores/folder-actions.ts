import type { ListFolder } from '@shared/types'
import { canonicalize, moveRow, toOrderEntries, type FolderListItem } from '../lib/folder-list'

/** 폴더 리스트를 쓰는 스토어의 IPC 이름 앞부분 (캐릭터·조각·바이브·캐릭터 레퍼런스) */
type FolderListNamespace = 'chars' | 'frags' | 'vibes' | 'crefs'

interface FolderListSlice<T extends FolderListItem> {
  folders: ListFolder[]
  items: T[]
}

export interface FolderListActions {
  createFolder: (name: string) => Promise<void>
  renameFolder: (id: number, name: string) => void
  toggleCollapse: (id: number) => void
  setFolderColor: (id: number, color: string | null) => void
  removeFolder: (id: number) => void
  move: (activeKey: string, overKey: string) => void
}

/**
 * 폴더 리스트 스토어 공용 폴더 동작 — 화면은 즉시 바꾸고 DB 저장은 `${ns}:folder…` 채널로 보낸다.
 * move는 순서를 그대로 `${ns}:reorder`로 보낸다 (조각 스토어는 참조 순서도 함께 갱신해 자기 move를 쓴다).
 */
export function folderListActions<T extends FolderListItem>(
  ns: FolderListNamespace,
  set: (partial: Partial<FolderListSlice<T>>) => void,
  get: () => FolderListSlice<T>
): FolderListActions {
  return {
    createFolder: async (name) => {
      const { id } = await window.nais.invoke(`${ns}:folderCreate`, { name })
      set({ folders: [...get().folders, { id, name, collapsed: false, color: null }] })
    },

    renameFolder: (id, name) => {
      set({ folders: get().folders.map((f) => (f.id === id ? { ...f, name } : f)) })
      void window.nais.invoke(`${ns}:folderRename`, { id, name })
    },

    toggleCollapse: (id) => {
      const folder = get().folders.find((f) => f.id === id)
      if (!folder) return
      set({
        folders: get().folders.map((f) => (f.id === id ? { ...f, collapsed: !f.collapsed } : f))
      })
      void window.nais.invoke(`${ns}:folderCollapse`, { id, collapsed: !folder.collapsed })
    },

    setFolderColor: (id, color) => {
      set({ folders: get().folders.map((f) => (f.id === id ? { ...f, color } : f)) })
      void window.nais.invoke(`${ns}:folderColor`, { id, color })
    },

    removeFolder: (id) => {
      const { folders, items } = get()
      const nextItems = items.map((c) => (c.folderId === id ? { ...c, folderId: null } : c))
      const nextFolders = folders.filter((f) => f.id !== id)
      set({ folders: nextFolders, items: canonicalize(nextFolders, nextItems) })
      void window.nais.invoke(`${ns}:folderDelete`, { id })
    },

    move: (activeKey, overKey) => {
      const { folders, items } = get()
      const next = moveRow(folders, items, activeKey, overKey)
      set(next)
      void window.nais.invoke(`${ns}:reorder`, { order: toOrderEntries(next.folders, next.items) })
    }
  }
}
