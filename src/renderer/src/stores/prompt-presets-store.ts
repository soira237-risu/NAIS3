import { create } from 'zustand'
import type { GenerationRequest, PresetParams, PromptParts, PromptPreset } from '@shared/types'
import { generationDefaultsForModel } from '@shared/nai-models'
import {
  DEFAULT_REQUEST,
  hasPendingMainParams,
  mergePromptParts,
  registerBeforeFlushHook,
  useGenerationStore
} from './generation-store'
import { t } from '../lib/i18n'

export const ACTIVE_PROMPT_PRESET_KEY = 'prompt_preset_active'

/** 프리셋에 함께 저장/복원되는 파라미터 (시드·캐릭터 제외) */
export function pickPresetParams(req: GenerationRequest): PresetParams {
  return {
    model: req.model,
    width: req.width,
    height: req.height,
    steps: req.steps,
    cfgScale: req.cfgScale,
    cfgRescale: req.cfgRescale,
    sampler: req.sampler,
    noiseSchedule: req.noiseSchedule,
    variety: req.variety,
    qualityToggle: req.qualityToggle,
    ucPreset: req.ucPreset
  }
}

/**
 * 프리셋 적용 시 복원할 파라미터 — 저장되지 않은 필드(구버전 params=null, NAIS2 이관 일부 필드)는
 * 기본값으로 채운다. 비워 두면 직전 프리셋 값이 남고, 그 값이 자동 저장으로 이 프리셋에 굳는다.
 * 모델이 저장돼 있지 않으면 지금 모델을 유지하고 그 모델의 기본값을 쓴다.
 */
export function presetParamsForApply(
  params: PresetParams | null,
  currentModel: string
): PresetParams {
  const model = params?.model ?? currentModel
  const stored = Object.fromEntries(
    Object.entries(params ?? {}).filter(([, v]) => v !== undefined)
  ) as PresetParams
  return {
    ...pickPresetParams({ ...DEFAULT_REQUEST, model, ...generationDefaultsForModel(model) }),
    ...stored
  }
}

export type PromptPresetSyncSnapshot = Pick<
  PromptPreset,
  'prompt' | 'negativePrompt' | 'params'
> & {
  /** undefined = 조각 비교/저장 제외 (3분할 꺼짐 등 — 저장된 조각을 건드리지 않음) */
  promptParts?: PromptParts | null
}

/** 실질 분할일 때만 저장 — 가변/디테일이 비었으면 null (병합 프롬프트만으로 충분) */
export function normalizePresetParts(parts: PromptParts | null | undefined): PromptParts | null {
  if (!parts) return null
  return parts.additional.trim() || parts.detail.trim() ? parts : null
}

/**
 * v10 이전/NAIS2 이관 프리셋은 params=null이다.
 * 프리셋 적용 직후 자동 저장이 돌면 현재 기본 생성값(28/6/0.56/euler/Heavy 등)을
 * 모든 레거시 프리셋에 역으로 채워 넣을 수 있으므로, 텍스트가 그대로인 상태의
 * "params만 다름"은 사용자 편집으로 보지 않는다.
 */
export function shouldSyncPromptPreset(
  preset: PromptPresetSyncSnapshot,
  next: PromptPresetSyncSnapshot
): boolean {
  const promptChanged =
    preset.prompt !== next.prompt || preset.negativePrompt !== next.negativePrompt
  const partsChanged =
    next.promptParts !== undefined &&
    JSON.stringify(normalizePresetParts(preset.promptParts)) !==
      JSON.stringify(normalizePresetParts(next.promptParts))
  const paramsChanged = JSON.stringify(preset.params) !== JSON.stringify(next.params)
  if (!promptChanged && !partsChanged && preset.params == null) return false
  return promptChanged || partsChanged || paramsChanged
}

/** 분할 프롬프트를 prompt 전체를 base로 재시드 (저장된 조각이 없거나 못 쓸 때) */
export function splitPromptForPreset(prompt: string): PromptParts {
  return { base: prompt, additional: '', detail: '' }
}

/**
 * 프리셋 적용 시 복원할 3분할 조각 — 저장된 조각의 병합이 프리셋 prompt와 일치할 때만 사용.
 * (3분할 꺼진 상태에서 prompt만 고친 경우 조각이 낡아있을 수 있어 재시드로 폴백)
 */
export function partsForApply(p: Pick<PromptPreset, 'prompt' | 'promptParts'>): PromptParts {
  if (p.promptParts && mergePromptParts(p.promptParts) === p.prompt) return p.promptParts
  return splitPromptForPreset(p.prompt)
}

type RequestPromptSnapshot = Pick<GenerationRequest, 'prompt' | 'negativePrompt'>

function matchesPresetText(
  preset: Pick<PromptPreset, 'prompt' | 'negativePrompt'>,
  request: RequestPromptSnapshot
): boolean {
  return preset.prompt === request.prompt && preset.negativePrompt === request.negativePrompt
}

function findUniqueMatchingPreset(
  items: readonly PromptPreset[],
  request: RequestPromptSnapshot
): PromptPreset | null {
  if (!request.prompt && !request.negativePrompt) return null
  const matches = items.filter((preset) => matchesPresetText(preset, request))
  return matches.length === 1 ? matches[0] : null
}

function parsePresetId(raw: string | null): number | null {
  if (!raw) return null
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * DB settings('prompt_preset_active')를 진실 공급원으로 삼아 활성 프리셋을 복원한다.
 * - DB 값이 있으면 우선 사용한다. 단, 현재 main_params가 그 프리셋과 다르고 정확히 다른
 *   프리셋 하나와 일치하면(다중 브라우저·비정상 종료로 어긋난 상태) 일치하는 프리셋으로 복구한다.
 * - DB 값이 아직 없는 구버전(localStorage 이관)이나 백업 복원 직후에는 main_params와 실제로
 *   일치하는 프리셋만 채택해, 다른 브라우저의 낡은 localStorage가 엉뚱한 프리셋을 덮어쓰지 않게 한다.
 */
export function resolveLoadedActivePresetId(
  items: readonly PromptPreset[],
  storedActive: string | null,
  legacyLocalActive: string | null,
  request: RequestPromptSnapshot | null
): { activeId: number | null; shouldPersist: boolean } {
  if (storedActive !== null) {
    if (storedActive === '') return { activeId: null, shouldPersist: false }
    const id = parsePresetId(storedActive)
    const stored = id != null ? items.find((preset) => preset.id === id) : undefined
    if (!stored) return { activeId: null, shouldPersist: true }
    if (request && !matchesPresetText(stored, request)) {
      const matched = findUniqueMatchingPreset(items, request)
      if (matched && matched.id !== stored.id) {
        return { activeId: matched.id, shouldPersist: true }
      }
    }
    return { activeId: stored.id, shouldPersist: false }
  }

  const legacyId = parsePresetId(legacyLocalActive)
  const legacy = legacyId != null ? items.find((preset) => preset.id === legacyId) : undefined
  if (request) {
    if (legacy && matchesPresetText(legacy, request)) {
      return { activeId: legacy.id, shouldPersist: true }
    }
    const matched = findUniqueMatchingPreset(items, request)
    if (matched) return { activeId: matched.id, shouldPersist: true }
    return { activeId: null, shouldPersist: true }
  }
  return { activeId: legacy?.id ?? null, shouldPersist: legacy != null }
}

function readLocalActivePreset(): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    return localStorage.getItem(ACTIVE_PROMPT_PRESET_KEY)
  } catch {
    return null
  }
}

function writeLocalActivePreset(activeId: number | null): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (activeId == null) localStorage.removeItem(ACTIVE_PROMPT_PRESET_KEY)
    else localStorage.setItem(ACTIVE_PROMPT_PRESET_KEY, String(activeId))
  } catch {
    // 스토리지 제한 환경에서는 무시
  }
}

function persistActivePresetSetting(activeId: number | null): void {
  writeLocalActivePreset(activeId)
  if (typeof window === 'undefined' || !window.nais) return
  void window.nais
    .invoke('settings:set', {
      key: ACTIVE_PROMPT_PRESET_KEY,
      value: activeId == null ? '' : String(activeId)
    })
    .catch(() => undefined)
}

function parseMainParams(raw: string | null, splitEnabled: boolean): GenerationRequest | null {
  if (!raw) return null
  try {
    const parsed = { ...DEFAULT_REQUEST, ...(JSON.parse(raw) as Partial<GenerationRequest>) }
    delete parsed.source
    if (
      splitEnabled &&
      (!parsed.promptParts || mergePromptParts(parsed.promptParts) !== parsed.prompt)
    ) {
      parsed.promptParts = { base: parsed.prompt, additional: '', detail: '' }
    }
    return parsed
  } catch {
    return null
  }
}

let activeSeq = 0
let transitionSeq = 0
let suppressAutoSyncDepth = 0
let syncTimer: ReturnType<typeof setTimeout> | undefined
let pendingSync = false
let lastSyncFailed = false

export function isPresetAutoSyncSuppressed(): boolean {
  return suppressAutoSyncDepth > 0
}

/** 프리셋 전환·원격 재동기화 같은 프로그래밍적 request 갱신이 자동 저장을 유발하지 않게 감싼다 */
export function runWithoutPresetAutoSync<T>(fn: () => T): T {
  suppressAutoSyncDepth++
  try {
    return fn()
  } finally {
    suppressAutoSyncDepth--
  }
}

export function clearPendingPresetSync(): void {
  clearTimeout(syncTimer)
  syncTimer = undefined
  pendingSync = false
}

export function scheduleActivePromptPresetSync(): void {
  if (suppressAutoSyncDepth > 0) return
  const { loaded, activeId } = usePromptPresetsStore.getState()
  if (!loaded || activeId == null || !useGenerationStore.getState().hydrated) return
  clearTimeout(syncTimer)
  pendingSync = true
  syncTimer = setTimeout(() => {
    syncTimer = undefined
    void syncActivePromptPreset()
  }, 500)
}

/** 활성 프리셋에 현재 편집 저장 — 실제 변경이 있을 때만 (자동 저장과 전환·복제·생성 전 즉시 반영이 공유) */
export async function syncActivePromptPreset(): Promise<void> {
  clearTimeout(syncTimer)
  syncTimer = undefined
  pendingSync = false
  const { presets, activeId, update } = usePromptPresetsStore.getState()
  const p = presets.find((x) => x.id === activeId)
  if (!p) return
  const gen = useGenerationStore.getState()
  // 저장된 파라미터를 불러오기 전의 기본 요청을 활성 프리셋에 쓰지 않는다
  if (!gen.hydrated) return
  const { prompt, negativePrompt } = gen.request
  const params = pickPresetParams(gen.request)
  // 3분할 켜진 동안만 조각을 프리셋에 저장 — 꺼져 있으면 저장된 조각을 건드리지 않음
  const promptParts = gen.promptSplitEnabled
    ? normalizePresetParts(gen.request.promptParts)
    : undefined
  if (shouldSyncPromptPreset(p, { prompt, negativePrompt, params, promptParts })) {
    try {
      await update(p.id, {
        prompt,
        negativePrompt,
        params,
        ...(promptParts !== undefined ? { promptParts } : {})
      })
      lastSyncFailed = false
      // 다른 탭이 활성 프리셋을 바꿨더라도 방금 저장한 편집과 활성 프리셋을 일치시킨다
      persistActivePresetSetting(p.id)
    } catch {
      lastSyncFailed = true
    }
  }
}

export function flushActivePromptPreset(): void {
  if (!pendingSync && !lastSyncFailed) return
  void syncActivePromptPreset()
}

/** 프리셋 전환 — 대기 중인 편집 저장 → 최신 목록에서 조회 → 활성/요청 즉시 영속 (중복 호출·레이스 방지) */
export async function applyPromptPreset(id: number): Promise<boolean> {
  const seq = ++transitionSeq
  clearPendingPresetSync()
  await syncActivePromptPreset()
  if (seq !== transitionSeq) return false
  const p = usePromptPresetsStore.getState().presets.find((x) => x.id === id)
  if (!p) return false
  runWithoutPresetAutoSync(() => {
    // 활성 프리셋을 먼저 바꿔야 이전 프리셋이 적용값으로 자동 저장되는 레이스가 없다.
    usePromptPresetsStore.getState().setActive(id)
    // 파라미터도 함께 복원 — 저장되지 않은 필드는 직전 프리셋 값 대신 기본값으로.
    // 3분할 조각은 프리셋에 저장된 것을 복원 (없거나 낡았으면 prompt를 base로 재시드)
    useGenerationStore.getState().patchRequest(
      {
        prompt: p.prompt,
        promptParts: partsForApply(p),
        negativePrompt: p.negativePrompt,
        ...presetParamsForApply(p.params, useGenerationStore.getState().request.model)
      },
      { flush: true }
    )
  })
  clearPendingPresetSync()
  return true
}

/** 백그라운드에서 돌아온 웹 클라이언트가 다른 기기/탭에서 바뀐 프리셋·프롬프트를 안전하게 따라잡는다 */
export function bindPromptPresetEvents(): () => void {
  const unhookFlush = registerBeforeFlushHook(flushActivePromptPreset)
  const offMissed = window.nais.on('events:missed', () => {
    const presetState = usePromptPresetsStore.getState()
    const genState = useGenerationStore.getState()
    if (!presetState.loaded || !genState.hydrated) return
    if (pendingSync || lastSyncFailed || hasPendingMainParams()) return
    const seq = activeSeq
    void Promise.all([
      window.nais.invoke('promptPresets:list', undefined),
      window.nais.invoke('settings:get', { key: ACTIVE_PROMPT_PRESET_KEY }),
      window.nais.invoke('settings:get', { key: 'main_params' }),
      window.nais.invoke('settings:get', { key: 'prompt_split_enabled' })
    ])
      .then(([{ items }, { value: storedActive }, { value: mainParamsRaw }, { value: splitRaw }]) => {
        if (seq !== activeSeq || pendingSync || lastSyncFailed || hasPendingMainParams()) return
        const latestGen = useGenerationStore.getState()
        const splitEnabled = splitRaw !== null ? splitRaw === '1' : latestGen.promptSplitEnabled
        const remoteRequest = parseMainParams(mainParamsRaw, splitEnabled)
        const requestSnapshot = remoteRequest ?? latestGen.request
        const resolved = resolveLoadedActivePresetId(
          items,
          storedActive,
          readLocalActivePreset(),
          requestSnapshot
        )
        runWithoutPresetAutoSync(() => {
          usePromptPresetsStore.setState({ presets: items, activeId: resolved.activeId })
          if (resolved.shouldPersist) persistActivePresetSetting(resolved.activeId)
          else writeLocalActivePreset(resolved.activeId)
          if (
            remoteRequest &&
            (JSON.stringify(remoteRequest) !== JSON.stringify(latestGen.request) ||
              splitEnabled !== latestGen.promptSplitEnabled)
          ) {
            useGenerationStore.setState({ request: remoteRequest, promptSplitEnabled: splitEnabled })
          }
        })
      })
      .catch(() => undefined)
  })
  return () => {
    unhookFlush()
    offMissed()
  }
}

interface PromptPresetsState {
  presets: PromptPreset[]
  loaded: boolean
  /** 활성 프리셋 — 메인 프롬프트 편집이 여기로 자동 저장된다 (NAIS2 방식) */
  activeId: number | null
  setActive: (id: number | null) => void
  load: () => Promise<void>
  create: (
    name: string,
    prompt: string,
    negativePrompt: string,
    params?: PresetParams
  ) => Promise<number>
  update: (
    id: number,
    patch: Partial<
      Pick<PromptPreset, 'name' | 'prompt' | 'negativePrompt' | 'params' | 'promptParts'>
    >
  ) => Promise<void>
  /** 드래그 정렬 — 새 id 순서 반영 */
  reorder: (ids: number[]) => Promise<void>
  remove: (id: number) => Promise<void>
  /** 복제 — 사본은 목록 끝에 추가된다. 새 id 반환 (원본이 없으면 null) */
  duplicate: (id: number) => Promise<number | null>
}

export const usePromptPresetsStore = create<PromptPresetsState>((set, get) => ({
  presets: [],
  loaded: false,
  activeId: null,
  setActive: (activeId) => {
    activeSeq++
    set({ activeId })
    persistActivePresetSetting(activeId)
  },
  load: async () => {
    const seq = activeSeq
    const genBefore = useGenerationStore.getState()
    const [{ items }, { value: storedActive }, mainParamsRes] = await Promise.all([
      window.nais.invoke('promptPresets:list', undefined),
      window.nais.invoke('settings:get', { key: ACTIVE_PROMPT_PRESET_KEY }),
      genBefore.hydrated
        ? Promise.resolve(null)
        : window.nais.invoke('settings:get', { key: 'main_params' })
    ])
    const genAfter = useGenerationStore.getState()
    const requestSnapshot: RequestPromptSnapshot | null = genAfter.hydrated
      ? genAfter.request
      : parseMainParams(mainParamsRes?.value ?? null, genAfter.promptSplitEnabled)

    // load 도중 사용자가 이미 setActive를 호출했다면 그 선택을 존중한다 (목록에 사라진 경우만 정리)
    if (seq !== activeSeq) {
      set({ presets: items, loaded: true })
      const { activeId } = get()
      if (activeId != null && !items.some((p) => p.id === activeId)) get().setActive(null)
      return
    }

    const resolved = resolveLoadedActivePresetId(
      items,
      storedActive,
      readLocalActivePreset(),
      requestSnapshot
    )
    set({ presets: items, loaded: true, activeId: resolved.activeId })
    if (resolved.shouldPersist) persistActivePresetSetting(resolved.activeId)
    else writeLocalActivePreset(resolved.activeId)
  },
  create: async (name, prompt, negativePrompt, params) => {
    const { id } = await window.nais.invoke('promptPresets:create', {
      name,
      prompt,
      negativePrompt,
      params
    })
    const { items } = await window.nais.invoke('promptPresets:list', undefined)
    set({ presets: items, loaded: true })
    return id
  },
  update: async (id, patch) => {
    set({ presets: get().presets.map((p) => (p.id === id ? { ...p, ...patch } : p)) })
    await window.nais.invoke('promptPresets:update', { id, patch })
  },
  reorder: async (ids) => {
    const byId = new Map(get().presets.map((p) => [p.id, p]))
    set({ presets: ids.flatMap((id) => byId.get(id) ?? []) })
    await window.nais.invoke('promptPresets:reorder', { ids })
  },
  duplicate: async (id) => {
    const { id: newId } = await window.nais.invoke('promptPresets:duplicate', { id })
    const { items } = await window.nais.invoke('promptPresets:list', undefined)
    set({ presets: items, loaded: true })
    return newId || null
  },
  remove: async (id) => {
    const { presets, activeId } = get()
    const idx = presets.findIndex((p) => p.id === id)
    const rest = presets.filter((p) => p.id !== id)
    set({ presets: rest })
    await window.nais.invoke('promptPresets:delete', { id })
    if (activeId !== id) return
    clearPendingPresetSync()
    // 활성 프리셋을 삭제한 경우 — 편집 내용이 어디에도 저장 안 되는 상태를 만들지 않는다:
    if (rest.length > 0) {
      // 1) 이전 프리셋(없으면 첫 번째)으로 자동 전환 + 적용
      const next = rest[Math.max(0, idx - 1)]
      runWithoutPresetAutoSync(() => {
        get().setActive(next.id)
        const gen = useGenerationStore.getState()
        gen.patchRequest(
          {
            prompt: next.prompt,
            promptParts: partsForApply(next),
            negativePrompt: next.negativePrompt,
            ...presetParamsForApply(next.params, gen.request.model)
          },
          { flush: true }
        )
      })
    } else {
      // 2) 전부 삭제됐으면 기본 프리셋을 새로 만들어 활성화 (빈 프롬프트)
      const params = pickPresetParams(useGenerationStore.getState().request)
      const newId = await get().create(t('ui.default'), '', '', params)
      runWithoutPresetAutoSync(() => {
        get().setActive(newId)
        useGenerationStore
          .getState()
          .patchRequest(
            { prompt: '', promptParts: splitPromptForPreset(''), negativePrompt: '' },
            { flush: true }
          )
      })
    }
  }
}))
