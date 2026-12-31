import { History, Trash2 } from 'lucide-react'
import { memo, useEffect, useId, useRef, useState } from 'react'
import { hasActiveSearchFilter } from '@shared/search-query'
import type { HistoryItem } from '@shared/types'
import { thumbnailSources } from '@shared/thumbnail-url'
import { thumbnailFallback } from '../lib/constants'
import { useGridThumbnailSizes } from '../lib/thumbnail-sizes'
import { isAndroid } from '../lib/platform'
import { cn } from '../lib/utils'
import { useT } from '../lib/i18n'
import { KindBadge } from '../lib/kind-icon'
import { isTouchClick } from '../lib/touch-input'
import { useGenerationStore } from '../stores/generation-store'
import { useLayoutStore } from '../stores/layout-store'
import { askConfirm } from '../stores/dialog-store'
import { toast } from '../stores/toast-store'
import { ImageContextMenu } from './image-context-menu'
import { ImageSearchCount, ImageSearchPanel, ImageSearchPill } from './image-filter-bar'
import { LazyRow, LazyRows } from './lazy-row'

export function HistoryPanel(): React.JSX.Element {
  const t = useT()
  const history = useGenerationStore((s) => s.history)
  const historyTotal = useGenerationStore((s) => s.historyTotal)
  const viewingFilePath = useGenerationStore((s) => s.viewingFilePath)
  const view = useGenerationStore((s) => s.view)
  const refreshHistory = useGenerationStore((s) => s.refreshHistory)
  const historyUnfilteredTotal = useGenerationStore((s) => s.historyUnfilteredTotal)
  const historyFilter = useGenerationStore((s) => s.historyFilter)
  const setHistoryFilter = useGenerationStore((s) => s.setHistoryFilter)
  const loadMoreHistory = useGenerationStore((s) => s.loadMoreHistory)
  const filtered = hasActiveSearchFilter(historyFilter)
  const hasMore = history.length < historyTotal
  const scrollRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const searchPillRef = useRef<HTMLButtonElement>(null)
  const searchPanelId = useId()
  const [searchOpen, setSearchOpen] = useState(false)
  // Tiles are square: their width is the thumbnail's short side
  const [gridRef, thumbSizes] = useGridThumbnailSizes()

  // 무한 스크롤 — 바닥 가까이 오면 다음 60장
  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !hasMore) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMoreHistory()
      },
      { root: scrollRef.current, rootMargin: '400px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMore, history.length, loadMoreHistory])

  // 필터가 바뀌면 맨 위부터
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [historyFilter])

  const clearAll = async (): Promise<void> => {
    const ok = await askConfirm(t('ui.clearAllHistory'), {
      message: t(
        'ui.clearsValueGenerationRecordsIncludingSceneGalleriesImageFilesInT1cb5e46',
        historyUnfilteredTotal.toLocaleString()
      ),
      confirmLabel: t('ui.clearAll'),
      danger: true
    })
    if (!ok) return
    const { count } = await window.nais.invoke('images:clearAll', undefined)
    view(null)
    void refreshHistory()
    toast(t('ui.clearedValueRecordsFilesPreserved', count.toLocaleString()), 'success')
  }

  return (
    <aside className="flex h-full w-full flex-col rounded-xl border border-line bg-surface">
      {/* 헤더는 창 드래그 영역 */}
      <div className="drag flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
        <History size={14} className="text-muted" />
        <span className="text-[13px] font-medium">{t('ui.history')}</span>
        <ImageSearchPill
          open={searchOpen}
          filter={historyFilter}
          panelId={searchPanelId}
          buttonRef={searchPillRef}
          onToggle={() => setSearchOpen((v) => !v)}
          className="ml-auto"
        />
        <span className="font-mono text-[11px] text-faint">
          {historyUnfilteredTotal.toLocaleString()}
        </span>
        {/* 필터 중엔 감춘다 — 보이는 일부가 아니라 전체 기록을 지우는 버튼이라 헷갈린다 */}
        {!filtered && historyUnfilteredTotal > 0 && (
          <button
            className="no-drag grid size-6 place-items-center rounded text-faint transition-colors hover:text-danger-ink"
            title={t('ui.clearAll')}
            onClick={() => void clearAll()}
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>
      {/* 검색 패널과 결과 수는 목록 위에 떠 있다 — 목록이 밀려 내려가지 않게 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <ImageSearchPanel
          id={searchPanelId}
          scope="history"
          compact
          filter={historyFilter}
          onChange={setHistoryFilter}
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          anchorRef={searchPillRef}
          className="inset-x-1.5 top-1.5"
        />
        <ImageSearchCount
          filter={historyFilter}
          total={historyTotal}
          unfilteredTotal={historyUnfilteredTotal}
        />
        {/* 스크롤바 숨김(공간 0) → 좌우 p-1.5 완전 대칭. 트랙패드/휠로 스크롤 */}
        <div ref={scrollRef} className="no-scrollbar min-h-0 flex-1 overflow-y-auto p-1.5">
          {history.length === 0 && filtered ? (
            // 가운데에 둔다 — 위쪽은 열린 검색 패널이 덮고 있을 수 있다
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
              <p className="text-[12px] text-faint">{t('ui.searchNoResults')}</p>
              <button
                type="button"
                className="rounded-md border border-line px-2 py-1 text-[11.5px] text-muted transition-colors hover:bg-surface-2 hover:text-ink"
                onClick={() => setHistoryFilter({})}
              >
                {t('ui.searchReset')}
              </button>
            </div>
          ) : history.length === 0 ? (
            <p className="mt-8 text-center text-[12px] text-faint">{t('ui.nothingYet')}</p>
          ) : (
            // 폰 폭에서는 전체 폭 탭이라 세 칸 격자
            <LazyRows className="grid grid-cols-1 gap-1.5 max-md:grid-cols-3" boxRef={gridRef}>
              {history.map((item) => (
                <LazyRow key={item.id} placeholder={{ aspectRatio: '1 / 1' }}>
                  {() => (
                    <HistoryThumb
                      item={item}
                      viewing={viewingFilePath === item.filePath}
                      sizes={thumbSizes}
                    />
                  )}
                </LazyRow>
              ))}
              {hasMore && <div ref={sentinelRef} className="h-px" aria-hidden />}
            </LazyRows>
          )}
        </div>
      </div>
    </aside>
  )
}

async function deleteOne(id: number, filePath: string): Promise<void> {
  try {
    await window.nais.invoke('images:delete', { id })
  } catch (error) {
    // A declined trash prompt (Android) keeps the image without a message
    if (!(error instanceof Error && error.name === 'AbortError'))
      toast(error instanceof Error ? error.message : String(error), 'error')
    return
  }
  const { viewingFilePath, view, refreshHistory } = useGenerationStore.getState()
  if (viewingFilePath === filePath) view(null)
  void refreshHistory()
}

/** 히스토리 한 칸. 목록이 갱신되거나 다른 이미지를 골라도 바뀐 칸만 다시 그린다 */
const HistoryThumb = memo(function HistoryThumb({
  item,
  viewing,
  sizes
}: {
  item: HistoryItem
  viewing: boolean
  /** Thumbnail `sizes` for the tile width (useGridThumbnailSizes) */
  sizes: string | undefined
}): React.JSX.Element {
  const t = useT()
  return (
    <ImageContextMenu
      filePath={item.filePath}
      onDelete={() => void deleteOne(item.id, item.filePath)}
    >
      <button
        className={cn(
          'group relative aspect-square overflow-hidden rounded-md border border-line bg-paper transition-all',
          viewing && 'ring-2 ring-accent'
        )}
        title={`seed ${item.seed ?? '?'}`}
        onClick={() => {
          const layout = useLayoutStore.getState()
          useGenerationStore.getState().view(item.filePath)
          layout.setCenterMode('main') // 씬/디렉터 페이지에서도 클릭 시 메인으로 이동해 원본 표시
          layout.setMobileTab('result') // 폰 폭: 히스토리 탭에서 결과 탭으로 넘겨 원본 표시
          layout.setCompactPane('view') // 안드로이드 앱: 고른 이미지가 보이는 칸으로
        }}
      >
        {item.thumbnailUrl && (
          <img
            {...thumbnailSources(item.thumbnailUrl, sizes)}
            src={item.thumbnailUrl}
            className="size-full object-cover"
            loading="lazy"
            decoding="async"
            {...thumbnailFallback(item.filePath)}
            // 프리뷰로 드래그해서 메타데이터 열기. 안드로이드는 끈다: 터치 끌기가 길게 눌러 여는 메뉴를 가로챈다
            draggable={!isAndroid}
            onDragStart={(e) => {
              e.dataTransfer.setData('nais/file-path', item.filePath)
              e.dataTransfer.effectAllowed = 'copy'
            }}
            alt=""
          />
        )}
        <KindBadge kind={item.kind} />
        {/* 호버 삭제 — 기록만 삭제 (파일 보존). 터치 화면에는 호버가 없어 늘 보이게 되는데, 확인 없이
            지우는 버튼이 썸네일 위에 있으면 잘못 누르기 쉽다 — 숨기고 길게 누르기 메뉴의 삭제를 쓴다.
            hover가 있다고 알리는 터치 기기도 있어 폰 폭에서는 늘 숨기고, 손가락 탭은 지우지 않고
            썸네일 탭(이미지 열기)으로 넘긴다 */}
        <span
          role="button"
          className="absolute right-1 top-1 grid size-6 place-items-center rounded-full bg-black/45 text-white opacity-0 backdrop-blur transition hover:bg-danger hover:text-on-danger group-hover:opacity-100 max-md:hidden touch:hidden"
          title={t('ui.removeFromHistoryFilePreserved')}
          onClick={(e) => {
            if (isTouchClick(e)) return
            e.stopPropagation()
            void deleteOne(item.id, item.filePath)
          }}
        >
          <Trash2 size={12} />
        </span>
      </button>
    </ImageContextMenu>
  )
})
