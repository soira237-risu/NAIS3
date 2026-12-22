import { useEffect, useId, useMemo } from 'react'
import { keepFocusedFieldVisible } from '../lib/compact-sheet'
import { bindMobileTabFollow, TABLET_TABS, tabletTab } from '../lib/mobile-tabs'
import { TABLET_SHORT_HEIGHT, useSoftKeyboard } from '../lib/soft-keyboard'
import { cn } from '../lib/utils'
import { useGenerationStore } from '../stores/generation-store'
import { useLayoutStore } from '../stores/layout-store'
import { DirectorMode } from './director-mode'
import { HistoryPanel } from './history-panel'
import { MobileTabBar, MobileTabPanel, MoreScreen } from './mobile-shell'
import { PreviewPane } from './preview-pane'
import { PromptPanel } from './prompt-panel'

/**
 * 태블릿 폭(768px 이상, 3단 배치가 들어가지 않는 폭) 작업 화면. 프롬프트 패널은 왼쪽에 늘 두고, 오른쪽은
 * 폰처럼 하단 탭으로 결과·히스토리·더보기를 바꾼다. 디렉터는 자기 도구 칸이 따로 있어 화면 전체를 쓴다.
 */
export function TabletShell(): React.JSX.Element {
  const tab = useLayoutStore((s) => tabletTab(s.mobileTab))
  const wide = useLayoutStore((s) => s.centerMode === 'director' && s.mobileTab === 'more')
  const baseId = useId()
  const keyboardOpen = useSoftKeyboard(TABLET_SHORT_HEIGHT)
  useEffect(bindMobileTabFollow, [])
  useEffect(keepFocusedFieldVisible, [])
  // 왼쪽에서 생성하면 어느 탭을 보고 있었든 결과가 쌓이는 화면으로 (폰은 프롬프트 탭에서만 생성한다)
  useEffect(
    () =>
      useGenerationStore.subscribe((s, prev) => {
        if (s.localRuns !== prev.localRuns) useLayoutStore.getState().setMobileTab('result')
      }),
    []
  )
  // 탭을 바꿀 때 프롬프트 패널까지 다시 그리지 않게 고정
  const promptPanel = useMemo(() => <PromptPanel />, [])

  return (
    <>
      <div className={cn('flex w-[clamp(21.25rem,42vw,26rem)] shrink-0 min-h-0', wide && 'hidden')}>
        {promptPanel}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
        <div className="relative min-h-0 flex-1">
          <MobileTabPanel baseId={baseId} id="result" active={tab}>
            <div className="flex min-h-0 flex-1">
              <PreviewPane />
            </div>
          </MobileTabPanel>
          <MobileTabPanel baseId={baseId} id="history" active={tab}>
            <HistoryPanel />
          </MobileTabPanel>
          <MobileTabPanel baseId={baseId} id="more" active={tab}>
            <MoreScreen director={<DirectorMode />} sceneBar={false} />
          </MobileTabPanel>
        </div>
        {!keyboardOpen && <MobileTabBar baseId={baseId} tabs={TABLET_TABS} active={tab} />}
      </div>
    </>
  )
}
