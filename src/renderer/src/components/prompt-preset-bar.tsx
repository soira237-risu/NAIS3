import { memo, useEffect, useState } from 'react'
import { ChevronDown, Copy, Pencil, Plus, Trash2 } from 'lucide-react'
import {
  applyPromptPreset,
  clearPendingPresetSync,
  isPresetAutoSyncSuppressed,
  pickPresetParams,
  runWithoutPresetAutoSync,
  scheduleActivePromptPresetSync,
  splitPromptForPreset,
  syncActivePromptPreset,
  usePromptPresetsStore
} from '../stores/prompt-presets-store'
import { useGenerationStore } from '../stores/generation-store'
import { askConfirm, askText } from '../stores/dialog-store'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { SortableList, SortableRow } from './sortable-list'
import { cn } from '../lib/utils'
import { useT } from '../lib/i18n'

/**
 * 프롬프트 프리셋 드롭다운 (씬 프리셋과 동일 UX).
 * - 새 프리셋: 빈 프롬프트로 시작 (씬 프리셋처럼)
 * - 활성 프리셋: 메인 프롬프트/네거티브 편집이 자동 저장됨 (NAIS2 방식)
 */
export const PromptPresetBar = memo(function PromptPresetBar(): React.JSX.Element {
  const t = useT()
  const presets = usePromptPresetsStore((s) => s.presets)
  const loaded = usePromptPresetsStore((s) => s.loaded)
  const activeId = usePromptPresetsStore((s) => s.activeId)
  const setActive = usePromptPresetsStore((s) => s.setActive)
  const load = usePromptPresetsStore((s) => s.load)
  const create = usePromptPresetsStore((s) => s.create)
  const update = usePromptPresetsStore((s) => s.update)
  const remove = usePromptPresetsStore((s) => s.remove)
  const duplicate = usePromptPresetsStore((s) => s.duplicate)
  const reorder = usePromptPresetsStore((s) => s.reorder)
  const hydrated = useGenerationStore((s) => s.hydrated)
  const patch = useGenerationStore((s) => s.patchRequest)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  // 활성 프리셋에 편집 자동 저장 (디바운스) — 프롬프트 + 파라미터(스텝·CFG 등).
  // 마운트/하이드레이션 직후에는 무조건 저장하지 않고 실제 사용자 편집으로 request가 바뀔 때만 예약한다.
  // request 전체를 렌더 구독하지 않아 타이핑 리렌더를 방지한다.
  useEffect(() => {
    if (!loaded || !hydrated || activeId == null) return
    const unsub = useGenerationStore.subscribe((state, prev) => {
      if (state.request !== prev.request && !isPresetAutoSyncSuppressed()) {
        scheduleActivePromptPresetSync()
      }
    })
    return () => {
      unsub()
    }
  }, [activeId, loaded, hydrated])

  const active = presets.find((p) => p.id === activeId)

  const apply = async (id: number): Promise<void> => {
    setOpen(false) // 먼저 닫기 (B9)
    await applyPromptPreset(id)
  }

  // 복제 후 사본을 선택·적용 (새 프리셋 만들기와 같은 흐름). 사본으로 넘어가면 활성 프리셋의
  // 대기 중인 편집이 버려지므로 어느 프리셋을 복제하든 먼저 저장한다 (활성 프리셋 복제면 사본에도 반영)
  const duplicatePreset = async (id: number): Promise<void> => {
    setOpen(false)
    clearPendingPresetSync()
    await syncActivePromptPreset()
    const newId = await duplicate(id)
    if (newId != null) await applyPromptPreset(newId)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="no-drag flex h-8 w-full items-center gap-1.5 rounded-md border border-line bg-surface-2/50 px-2.5 text-[13px] font-medium hover:bg-surface-2">
          <span className="min-w-0 flex-1 truncate text-left">
            {active?.name ?? t('ui.promptPresets')}
          </span>
          <ChevronDown size={14} className="shrink-0 text-muted" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] p-1">
        <div className="max-h-72 overflow-y-auto overflow-x-hidden no-scrollbar">
          {presets.length === 0 ? (
            <p className="px-2 py-3 text-center text-[12px] text-faint">{t('ui.noSavedPresets')}</p>
          ) : (
            // 드래그로 순서 변경
            <SortableList ids={presets.map((p) => p.id)} onReorder={(ids) => void reorder(ids)}>
              {presets.map((p) => (
                <SortableRow
                  key={p.id}
                  id={p.id}
                  className="group gap-1"
                  onTap={() => void apply(p.id)}
                >
                  <div
                    className={cn(
                      'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]',
                      p.id === activeId && 'font-semibold text-accent-ink'
                    )}
                  >
                    <span className="truncate">{p.name}</span>
                  </div>
                  <button
                    className="shrink-0 rounded p-1 text-faint opacity-0 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 max-md:p-1.5 max-md:opacity-100 touch:opacity-100"
                    onClick={async () => {
                      const name = await askText(t('ui.presetName'), p.name)
                      if (name) void update(p.id, { name })
                    }}
                    title={t('ui.rename')}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    className="shrink-0 rounded p-1 text-faint opacity-0 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 max-md:p-1.5 max-md:opacity-100 touch:opacity-100"
                    onClick={() => void duplicatePreset(p.id)}
                    title={t('ui.duplicate')}
                    aria-label={t('ui.duplicate')}
                  >
                    <Copy size={12} />
                  </button>
                  <button
                    className="shrink-0 rounded p-1 text-faint opacity-0 hover:text-danger-ink focus-visible:opacity-100 group-hover:opacity-100 max-md:p-1.5 max-md:opacity-100 touch:opacity-100"
                    onClick={async () => {
                      if (await askConfirm(t('ui.deletePresetValue', p.name), { danger: true }))
                        void remove(p.id)
                    }}
                    title={t('ui.delete')}
                  >
                    <Trash2 size={12} />
                  </button>
                </SortableRow>
              ))}
            </SortableList>
          )}
        </div>
        <div className="my-1 h-px bg-line" />
        <button
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-accent-ink hover:bg-surface-2"
          onClick={async () => {
            const name = await askText(t('ui.newPresetName'), t('ui.newPreset'))
            if (!name?.trim()) return
            clearPendingPresetSync()
            await syncActivePromptPreset()
            const id = await create(
              name.trim(),
              '',
              '',
              pickPresetParams(useGenerationStore.getState().request)
            )
            // 빈 칸으로 시작 — 이후 편집이 이 프리셋에 자동 저장
            runWithoutPresetAutoSync(() => {
              setActive(id)
              patch(
                { prompt: '', promptParts: splitPromptForPreset(''), negativePrompt: '' },
                { flush: true }
              )
            })
            clearPendingPresetSync()
            setOpen(false)
          }}
        >
          <Plus size={14} /> {t('ui.newPreset')}
        </button>
      </PopoverContent>
    </Popover>
  )
})
