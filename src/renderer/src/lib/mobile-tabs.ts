import type { QueueStatus } from '@shared/types'
import { useGenerationStore } from '../stores/generation-store'
import { useLayoutStore } from '../stores/layout-store'

/** 폰 폭(compact)의 하단 탭 — 한 번에 한 화면 */
export type MobileTab = 'prompt' | 'result' | 'history' | 'more'

export const MOBILE_TABS: readonly MobileTab[] = ['prompt', 'result', 'history', 'more']

/** 태블릿은 프롬프트가 늘 보이므로 나머지만 탭으로 둔다 */
export const TABLET_TABS: readonly MobileTab[] = ['result', 'history', 'more']

/** 태블릿에서 실제로 보일 탭 — 폰에서 프롬프트 탭을 보다 넓어졌으면 결과를 보인다 */
export function tabletTab(tab: MobileTab): MobileTab {
  return tab === 'prompt' ? 'result' : tab
}

const isActive = (state: string): boolean => state === 'pending' || state === 'generating'

/** 큐에 새로 들어온(이전 상태에 없던) 대기·생성 중 항목이 있는지 — 생성을 막 시작했다는 신호 */
export function hasNewQueueItems(prev: QueueStatus | null, next: QueueStatus | null): boolean {
  if (!next) return false
  const known = new Set(prev?.items.map((item) => item.id) ?? [])
  return next.items.some((item) => isActive(item.state) && !known.has(item.id))
}

/**
 * 생성이 시작됐을 때 옮겨 갈 탭. 프롬프트 탭에서 생성했을 때만 옮긴다 — 다른 탭을 보는 중에
 * 큐가 늘어난 것(씬 예약 등)으로 화면을 빼앗지 않는다. 씬 모드에서 프롬프트 탭으로 와서 씬 생성을
 * 누르면 결과는 씬 화면에 쌓이므로 '더보기'(씬 화면)로 보낸다
 */
export function tabAfterGenerationStart(tab: MobileTab, centerMode: string): MobileTab | null {
  if (tab !== 'prompt') return null
  return centerMode === 'main' ? 'result' : 'more'
}

/** 탭 목록의 키보드 이동(WAI-ARIA tabs) — 좌우 화살표는 끝에서 반대편으로 돈다 */
export function tabForKey(
  current: MobileTab,
  key: string,
  tabs: readonly MobileTab[] = MOBILE_TABS
): MobileTab | null {
  const index = tabs.indexOf(current)
  const last = tabs.length - 1
  switch (key) {
    case 'ArrowLeft':
      return tabs[index <= 0 ? last : index - 1]
    case 'ArrowRight':
      return tabs[index >= last ? 0 : index + 1]
    case 'Home':
      return tabs[0]
    case 'End':
      return tabs[last]
    default:
      return null
  }
}

/**
 * 폰 폭 셸이 떠 있는 동안 다른 곳에서 일어난 일에 탭을 맞춘다. 해제 함수를 돌려준다.
 * - 프롬프트 탭에서 생성을 시작하면 결과(씬 모드면 씬 화면이 있는 '더보기')로
 * - 메뉴의 '디렉터 툴에서 열기' 등으로 다른 모드가 되면 그 화면이 있는 '더보기'로
 * - I2I·인페인트 소스를 고르면 소스 띠가 보이는 프롬프트 탭으로
 */
export function bindMobileTabFollow(): () => void {
  const layout = useLayoutStore.getState()
  if (layout.centerMode !== 'main') layout.setMobileTab('more')
  const offGeneration = useGenerationStore.subscribe((s, prev) => {
    const { mobileTab, centerMode, setMobileTab } = useLayoutStore.getState()
    if (s.queue !== prev.queue && hasNewQueueItems(prev.queue, s.queue)) {
      const next = tabAfterGenerationStart(mobileTab, centerMode)
      if (next) setMobileTab(next)
    }
    if (s.source && !prev.source) setMobileTab('prompt')
  })
  const offLayout = useLayoutStore.subscribe((s, prev) => {
    if (s.centerMode !== prev.centerMode && s.centerMode !== 'main') s.setMobileTab('more')
  })
  return () => {
    offGeneration()
    offLayout()
  }
}
