import type { QueueItemState, QueueItemSummary } from '@shared/types'

export interface QueueCounts {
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
