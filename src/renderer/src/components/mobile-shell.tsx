import {
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Globe,
  History,
  Image,
  LayoutGrid,
  Library,
  Monitor,
  Moon,
  PenLine,
  Settings,
  Sun,
  Wand2,
  type LucideIcon
} from 'lucide-react'
import { useEffect, useId, useRef } from 'react'
import type { MessageId } from '@shared/i18n'
import { isWebRuntime, useTabletLayout } from '../lib/compact'
import { keepFocusedFieldVisible } from '../lib/compact-sheet'
import { useT } from '../lib/i18n'
import {
  bindMobileTabFollow,
  MOBILE_TABS,
  tabForKey,
  tabletTab,
  type MobileTab
} from '../lib/mobile-tabs'
import { isGenerationActive, isPausedIdle } from '../lib/queue-view'
import { useSoftKeyboard } from '../lib/soft-keyboard'
import { cn } from '../lib/utils'
import { useGenerationStore } from '../stores/generation-store'
import { useLayoutStore, type CenterMode } from '../stores/layout-store'
import { useThemeStore, type Theme } from '../stores/theme-store'
import { HistoryPanel } from './history-panel'
import { LibraryMode } from './library-mode'
import { MobileUsageButton } from './mobile-usage'
import { PreviewPane } from './preview-pane'
import { PromptPanel } from './prompt-panel'
import { ResultActions } from './result-actions'
import { SceneGenerateBar } from './scene-generate-bar'
import { SceneMode } from './scene-mode'

const TABS: Record<MobileTab, { label: MessageId; icon: LucideIcon }> = {
  prompt: { label: 'ui.prompt', icon: PenLine },
  result: { label: 'ui.result', icon: Image },
  history: { label: 'ui.history', icon: History },
  more: { label: 'ui.mobileMore', icon: Ellipsis }
}

/** 더보기에서 여는 화면 — 넓은 화면의 상단 탭(PageNav)과 같은 순서 */
const MODES: { id: Exclude<CenterMode, 'main'>; label: MessageId; icon: LucideIcon }[] = [
  { id: 'scene', label: 'ui.scene', icon: LayoutGrid },
  { id: 'director', label: 'ui.director', icon: Wand2 },
  { id: 'library', label: 'ui.library', icon: Library },
  { id: 'websearch', label: 'ui.web', icon: Globe }
]

const THEMES: { mode: Theme; icon: LucideIcon; label: MessageId }[] = [
  { mode: 'light', icon: Sun, label: 'ui.light' },
  { mode: 'dark', icon: Moon, label: 'ui.dark' },
  { mode: 'system', icon: Monitor, label: 'ui.followSystemSetting' }
]

const isGenerating = (s: ReturnType<typeof useGenerationStore.getState>): boolean =>
  isGenerationActive(s.queue)
/** 일시정지로 멈춘 동안에는 깜빡임을 멈춘다 */
const isIdle = (s: ReturnType<typeof useGenerationStore.getState>): boolean => isPausedIdle(s.queue)

/**
 * 폰 폭(compact) 상단 바 — 넓은 화면의 타이틀 바 대신. 창 컨트롤·드래그 영역 없이 지금 화면 이름과
 * V5 게이지·Anlas 잔액·이번 생성 예상 소모(mobile-usage.tsx)만 두고, 생성 중에는 아래 가장자리에
 * 진행 막대를 그린다(어느 탭에서든 보이게)
 */
export function MobileTopBar(): React.JSX.Element {
  const t = useT()
  const tab = useLayoutStore((s) => s.mobileTab)
  const centerMode = useLayoutStore((s) => s.centerMode)
  const generating = useGenerationStore((s) => isGenerating(s) && !isIdle(s))
  const progress = useGenerationStore((s) => s.progress)
  const mode = tab === 'more' ? MODES.find((m) => m.id === centerMode) : undefined
  const tablet = useTabletLayout()
  const title = t(mode ? mode.label : TABS[tablet ? tabletTab(tab) : tab].label)
  const pct =
    progress && progress.totalSteps > 0
      ? Math.min(100, Math.round((progress.stepIx / progress.totalSteps) * 100))
      : null

  return (
    <header className="relative flex h-11 shrink-0 select-none items-center gap-2 bg-paper px-4">
      <span className="text-[13px] font-semibold tracking-[0.12em] text-faint">NAIS3</span>
      <h1 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">{title}</h1>
      <MobileUsageButton />
      {generating && (
        <div
          role="progressbar"
          aria-label={t('ui.generating')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct ?? undefined}
          className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-surface-2"
        >
          <div
            className={cn(
              'h-full bg-accent transition-[width] duration-300 motion-reduce:transition-none',
              // 스텝 진행 전(준비 중)에는 막대 일부가 깜빡여 생성 중임만 알린다
              pct === null && 'w-1/4 animate-pulse'
            )}
            style={pct === null ? undefined : { width: `${pct}%` }}
          />
        </div>
      )}
    </header>
  )
}

/**
 * 폰 폭 작업 화면 — 3단 배치 대신 하단 탭으로 한 번에 한 화면. 원본 패널을 전체 폭으로 그대로 쓰고,
 * 안 보이는 탭도 마운트해 둔다(입력 중인 프롬프트의 실행 취소 기록·스크롤 위치가 탭을 오가도 남게).
 * SidePageHost 안에 두어 툴 페이지가 열리면 탭 막대까지 덮는다.
 */
export function MobileShell(): React.JSX.Element {
  const tab = useLayoutStore((s) => s.mobileTab)
  const baseId = useId()
  const keyboardOpen = useSoftKeyboard()
  useEffect(bindMobileTabFollow, [])
  useEffect(keepFocusedFieldVisible, [])

  const panel = (id: MobileTab, children: React.ReactNode): React.JSX.Element => (
    <MobileTabPanel baseId={baseId} id={id} active={tab}>
      {children}
    </MobileTabPanel>
  )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <div className="relative min-h-0 flex-1">
        {panel('prompt', <PromptPanel />)}
        {panel(
          'result',
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex min-h-0 flex-1">
              <PreviewPane />
            </div>
            <ResultActions />
          </div>
        )}
        {panel('history', <HistoryPanel />)}
        {panel('more', <MoreScreen />)}
      </div>
      {/* 가상 키보드가 올라와 있으면 탭 막대를 접어 입력창 자리를 넓힌다.
          프롬프트 탭은 그동안 글을 쓰는 칸과 생성 줄만 남긴다 (assets/main.css의 data-soft-keyboard) */}
      {!keyboardOpen && <MobileTabBar baseId={baseId} tabs={MOBILE_TABS} active={tab} />}
    </div>
  )
}

/** 탭 하나의 화면. 안 보이는 탭도 마운트해 둔다 */
export function MobileTabPanel({
  baseId,
  id,
  active,
  children
}: {
  baseId: string
  id: MobileTab
  active: MobileTab
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section
      id={`${baseId}-${id}-panel`}
      role="tabpanel"
      aria-labelledby={`${baseId}-${id}-tab`}
      hidden={active !== id}
      className="absolute inset-0 flex min-w-0 flex-col"
    >
      {children}
    </section>
  )
}

export function MobileTabBar({
  baseId,
  tabs,
  active: tab
}: {
  baseId: string
  tabs: readonly MobileTab[]
  active: MobileTab
}): React.JSX.Element {
  const t = useT()
  const generating = useGenerationStore(isGenerating)
  const idle = useGenerationStore(isIdle)
  const refs = useRef(new Map<MobileTab, HTMLButtonElement>())

  const select = (next: MobileTab): void => {
    const layout = useLayoutStore.getState()
    // 결과 탭은 메인 미리보기 — 씬·디렉터 등을 보던 중이면 메인으로 돌아간다(넓은 화면의 '메인' 탭과 같다)
    if (next === 'result' && layout.centerMode !== 'main') layout.setCenterMode('main')
    layout.setMobileTab(next)
  }

  return (
    <nav
      role="tablist"
      aria-label={t('ui.mobileTabs')}
      className={cn(
        'grid shrink-0 gap-1 rounded-xl border border-line bg-surface p-1',
        tabs.length === 3 ? 'grid-cols-3' : 'grid-cols-4'
      )}
      onKeyDown={(e) => {
        const next = tabForKey(tab, e.key, tabs)
        if (!next) return
        e.preventDefault()
        select(next)
        refs.current.get(next)?.focus()
      }}
    >
      {tabs.map((id) => {
        const { label, icon: Icon } = TABS[id]
        const active = tab === id
        return (
          <button
            key={id}
            ref={(el) => {
              if (el) refs.current.set(id, el)
              else refs.current.delete(id)
            }}
            id={`${baseId}-${id}-tab`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`${baseId}-${id}-panel`}
            tabIndex={active ? 0 : -1}
            onClick={() => select(id)}
            className={cn(
              'relative flex h-12 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium transition-colors',
              active ? 'bg-surface-2 text-ink' : 'text-muted hover:text-ink'
            )}
          >
            <Icon size={18} aria-hidden />
            {t(label)}
            {/* 다른 탭을 보는 동안에도 생성 중임을 알린다 */}
            {id === 'result' && generating && !active && (
              <span
                aria-hidden
                className={cn(
                  'absolute right-[calc(50%-18px)] top-1.5 size-2 rounded-full bg-accent',
                  !idle && 'motion-safe:animate-pulse'
                )}
              />
            )}
          </button>
        )
      })}
    </nav>
  )
}

/**
 * 더보기 탭 — 메뉴 또는 메뉴에서 연 화면. director를 주면 안내 대신 그 화면을 그리고,
 * 프롬프트 패널(씬 생성 버튼이 있다)이 옆에 보이면 sceneBar를 끈다 (태블릿)
 */
export function MoreScreen({
  director,
  sceneBar
}: {
  director?: React.ReactNode
  sceneBar?: boolean
}): React.JSX.Element {
  const centerMode = useLayoutStore((s) => s.centerMode)
  if (centerMode === 'main') return <MoreMenu />
  return <ModeScreen mode={centerMode} director={director} sceneBar={sceneBar} />
}

/** 더보기 — 씬·디렉터·라이브러리 화면, 색상 모드, 설정 (넓은 화면에서 타이틀 바에 있던 것들) */
function MoreMenu(): React.JSX.Element {
  const t = useT()
  const hiddenPages = useLayoutStore((s) => s.hiddenPages)
  const setCenterMode = useLayoutStore((s) => s.setCenterMode)
  const setSettingsOpen = useLayoutStore((s) => s.setSettingsOpen)
  const theme = useThemeStore((s) => s.theme)
  const setTheme = useThemeStore((s) => s.setTheme)
  // 웹 검색은 Electron <webview>라 브라우저·서버에서는 열 수 없다
  const modes = MODES.filter(
    (m) => !hiddenPages.includes(m.id) && (m.id !== 'websearch' || !isWebRuntime())
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto rounded-xl border border-line bg-surface p-3">
      <MenuSection title={t('ui.pages')}>
        {modes.map(({ id, label, icon: Icon }) => (
          <MenuRow key={id} icon={Icon} label={t(label)} onClick={() => setCenterMode(id)} />
        ))}
      </MenuSection>
      <MenuSection title={t('ui.colorMode')}>
        <div role="radiogroup" aria-label={t('ui.colorMode')} className="grid grid-cols-3 gap-1.5">
          {THEMES.map(({ mode, icon: Icon, label }) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={theme === mode}
              onClick={() => setTheme(mode)}
              className={cn(
                'flex h-14 min-w-0 flex-col items-center justify-center gap-1 rounded-lg border px-1.5 text-[12px] transition-colors',
                theme === mode
                  ? 'border-accent/60 bg-accent-soft text-accent-ink'
                  : 'border-line text-muted hover:bg-surface-2 hover:text-ink'
              )}
            >
              <Icon size={15} aria-hidden className="shrink-0" />
              <span className="max-w-full truncate">{t(label)}</span>
            </button>
          ))}
        </div>
      </MenuSection>
      <MenuSection>
        <MenuRow icon={Settings} label={t('ui.settings')} onClick={() => setSettingsOpen(true)} />
      </MenuSection>
    </div>
  )
}

function MenuSection({
  title,
  children
}: {
  title?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="flex flex-col gap-1.5">
      {title && <h2 className="px-1 text-[12px] font-medium text-faint">{title}</h2>}
      <div className="flex flex-col gap-1">{children}</div>
    </section>
  )
}

function MenuRow({
  icon: Icon,
  label,
  onClick
}: {
  icon: LucideIcon
  label: string
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-12 items-center gap-3 rounded-lg px-3 text-left text-[14px] text-ink transition-colors hover:bg-surface-2"
    >
      <Icon size={18} aria-hidden className="shrink-0 text-muted" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <ChevronRight size={16} aria-hidden className="shrink-0 text-faint" />
    </button>
  )
}

/** 폰 폭에 맞춘 화면 — 안내 없이 화면 폭 그대로 그린다 */
const PHONE_READY_MODES: readonly CenterMode[] = ['scene', 'library']

/**
 * 더보기에서 연 화면. 폰 폭에 맞춘 화면(PHONE_READY_MODES)은 그대로 그리고, 넓은 화면 전용인 디렉터와
 * 데스크톱 전용인 웹은 안내만 보인다(디렉터의 캔버스·마스크 편집은 폰 폭에서 쓸 수 없다)
 */
export function ModeScreen({
  mode,
  director,
  sceneBar = true
}: {
  mode: CenterMode
  director?: React.ReactNode
  sceneBar?: boolean
}): React.JSX.Element {
  const t = useT()
  const fits = PHONE_READY_MODES.includes(mode) || (mode === 'director' && director !== undefined)
  const setCenterMode = useLayoutStore((s) => s.setCenterMode)
  const backRef = useRef<HTMLButtonElement>(null)
  const label = MODES.find((m) => m.id === mode)?.label

  // 메뉴에서 고른 화면으로 포커스를 옮긴다 — 메뉴 항목은 사라졌으므로
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true })
  }, [mode])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <div className="flex shrink-0 items-center gap-2">
        <button
          ref={backRef}
          type="button"
          onClick={() => setCenterMode('main')}
          className="flex h-10 items-center gap-1 rounded-lg pl-1.5 pr-3 text-[13px] text-muted transition-colors hover:bg-surface-2 hover:text-ink"
        >
          <ChevronLeft size={18} aria-hidden />
          {t('ui.mobileMore')}
        </button>
        {label && <h2 className="truncate text-[14px] font-semibold text-ink">{t(label)}</h2>}
      </div>
      {!fits && (
        <p
          role="note"
          className="shrink-0 rounded-lg border border-line bg-surface px-3 py-2 text-[12px] leading-snug text-muted"
        >
          {t(mode === 'websearch' ? 'ui.mobileWebUnavailable' : 'ui.mobileWideScreenNotice')}
        </p>
      )}
      {fits && (
        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {mode === 'scene' ? <SceneMode /> : mode === 'library' ? <LibraryMode /> : director}
        </div>
      )}
      {/* 예약한 씬을 이 화면에서 바로 생성 (넓은 화면의 프롬프트 패널 생성 버튼과 같은 동작) */}
      {mode === 'scene' && sceneBar && <SceneGenerateBar />}
    </div>
  )
}
