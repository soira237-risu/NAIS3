import type { BackupImportProgress } from '@shared/types'
import { t } from './i18n'
import { useCharactersStore } from '../stores/characters-store'
import { useFragmentsStore } from '../stores/fragments-store'
import { useGenerationStore } from '../stores/generation-store'
import { useLibraryStore } from '../stores/library-store'
import { usePromptPresetsStore } from '../stores/prompt-presets-store'
import { useCharRefsStore, useVibesStore } from '../stores/refs-store'
import { useScenesStore } from '../stores/scenes-store'
import { toast } from '../stores/toast-store'

type Translate = typeof t

export function formatImportProgress(tr: Translate, progress: BackupImportProgress | null): string {
  if (!progress) return tr('ui.backupImporting')
  switch (progress.phase) {
    case 'reading':
      return tr('ui.backupImportReading')
    case 'extracting':
      return progress.total
        ? tr(
            'ui.backupImportExtracting',
            (progress.completed ?? 0).toLocaleString(),
            progress.total.toLocaleString()
          )
        : tr('ui.backupImporting')
    case 'snapshotting':
      return tr('ui.backupImportSnapshotting')
    case 'applying':
      return tr('ui.backupImportApplying')
  }
}

/** 백업 파일을 골라 불러오고 관련 스토어를 새로고침. 불러왔으면 true (설정·온보딩 공용) */
export async function importBackup(
  onProgress?: (progress: BackupImportProgress | null) => void
): Promise<boolean> {
  const unsubscribe = onProgress ? window.nais.on('backup:importProgress', onProgress) : undefined
  try {
    const r = await window.nais.invoke('backup:import', undefined)
    if ('canceled' in r) return false
    if ('error' in r) {
      toast(t('ui.importErrorValue', r.error), 'error')
      return false
    }
    toast(r.summary, 'success')
    try {
      localStorage.removeItem('prompt_preset_active')
    } catch {
      // 스토리지 제한 환경에서는 무시
    }
    // 관련 스토어 새로고침
    void useCharactersStore.getState().load()
    void useFragmentsStore.getState().load()
    void useVibesStore.getState().load()
    void useCharRefsStore.getState().load()
    void useScenesStore.getState().loadPresets()
    useLibraryStore.getState().openStack(null)
    // 메인 프롬프트가 바뀌었으면 먼저 복원한 뒤 프리셋을 읽어 활성 프리셋 판정이 일치하게 한다
    if (r.needsPromptReload) await useGenerationStore.getState().hydrate()
    void usePromptPresetsStore.getState().load()
    return true
  } finally {
    unsubscribe?.()
    onProgress?.(null)
  }
}
