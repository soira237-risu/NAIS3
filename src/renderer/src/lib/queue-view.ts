import type { QueueItemState, QueueItemSummary, QueueStatus } from '@shared/types'

const isActiveState = (state: QueueItemState): boolean =>
  state === 'pending' || state === 'generating'

/** 생성 버튼과 같은 판정 — 대기/생성 중인 항목이 있으면 생성 중 */
export function isGenerationActive(queue: QueueStatus | null): boolean {
  return queue?.items.some((i) => isActiveState(i.state)) ?? false
}

/** 대기/생성 중인 항목 수 (생성 버튼 옆에 보이는 수) */
export function activeQueueCount(queue: QueueStatus | null): number {
  return queue?.items.filter((i) => isActiveState(i.state)).length ?? 0
}

/** 지금 생성 중인 씬 — 씬 생성이 아니면 null */
export function sceneInGeneration(queue: QueueStatus | null): number | null {
  return queue?.items.find((i) => i.state === 'generating')?.request.sceneId ?? null
}

interface QueueCounts {
  generating: number
  waiting: number
  held: number
  failed: number
  /** 실패한 것 가운데 다시 보낼 수 있는 수 (씬 예약으로 돌아간 것은 빠진다) */
  retryable: number
}

export function countQueue(items: readonly QueueItemSummary[]): QueueCounts {
  const counts: QueueCounts = { generating: 0, waiting: 0, held: 0, failed: 0, retryable: 0 }
  for (const { state, retryable } of items) {
    if (state === 'generating') counts.generating++
    else if (state === 'pending') counts.waiting++
    else if (state === 'held') counts.held++
    else if (state === 'failed') counts.failed++
    if (retryable) counts.retryable++
  }
  return counts
}

/** 대기열 화면에 보이는 상태와 그 순서 — 위에서부터 보내는 차례다. 완료·취소는 히스토리의 몫 */
const LISTED: readonly QueueItemState[] = ['generating', 'pending', 'held', 'failed']

export function listedQueueItems(items: readonly QueueItemSummary[]): QueueItemSummary[] {
  return LISTED.flatMap((state) => items.filter((item) => item.state === state))
}
