import { create } from 'zustand'
import type { IpcInvokeMap, QueueItemDetail } from '@shared/types'
import { toast } from './toast-store'

type QueueAction = 'queue:resume' | 'queue:retry' | 'queue:dismiss' | 'queue:cancel'

interface QueuePanelState {
  open: boolean
  setOpen: (open: boolean) => void
  /** 항목의 프롬프트·크기 — 상태 방송에는 없어서 창을 열 때 따로 읽는다 */
  details: ReadonlyMap<string, QueueItemDetail>
  loadDetails: () => Promise<void>
}

export const useQueuePanelStore = create<QueuePanelState>((set) => ({
  open: false,
  setOpen: (open) => set(open ? { open } : { open, details: new Map() }),
  details: new Map(),
  loadDetails: async () => {
    try {
      const { items } = await window.nais.invoke('queue:details', undefined)
      set({ details: new Map(items.map((item) => [item.id, item])) })
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error')
    }
  }
}))

/** 큐를 바꾸는 요청. 결과는 'queue:changed'로 온다 */
export async function changeQueue<C extends QueueAction>(
  channel: C,
  request: IpcInvokeMap[C]['req']
): Promise<void> {
  try {
    await window.nais.invoke(channel, request)
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), 'error')
  }
}
