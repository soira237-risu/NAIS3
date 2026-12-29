import type { DataScope } from '@shared/data-changes'
import type { IpcInvokeMap, ListFolder, Scene } from '@shared/types'
import { useCharactersStore } from '../stores/characters-store'
import { useFragmentsStore } from '../stores/fragments-store'
import { useCharRefsStore, useVibesStore } from '../stores/refs-store'
import { followCasts, refreshScenePresets, useScenesStore } from '../stores/scenes-store'
import { canonicalize, type FolderListItem } from './folder-list'
import { keepUnchanged } from './list-merge'
import { followRemote, type RemoteFollower } from './remote-follow'

/**
 * Several devices, one server: characters, fragments, references, casts and scenes changed on
 * another one show up here, instead of an old copy being used for a generation or saved over the
 * change. The prompt and its presets follow in prompt-presets-store (bindPromptPresetEvents).
 * Only the NAIS3 server sends these events.
 */

interface CardStore<T extends FolderListItem> {
  getState: () => { folders: ListFolder[]; items: T[] }
  setState: (state: { folders: ListFolder[]; items: T[] }) => void
  subscribe: (listener: () => void) => () => void
}

function followCards<T extends FolderListItem>(
  channel: 'chars:list' | 'frags:list' | 'vibes:list' | 'crefs:list',
  store: CardStore<T>,
  onApplied?: (items: T[]) => void
): RemoteFollower {
  return followRemote<IpcInvokeMap[typeof channel]['res']>({
    ready: () => true,
    local: () => [store.getState().folders, store.getState().items],
    subscribe: store.subscribe,
    read: () => window.nais.invoke(channel, undefined),
    apply: ({ folders, items }) => {
      const next = items as unknown as T[]
      store.setState({
        folders,
        items: keepUnchanged(store.getState().items, canonicalize(folders, next))
      })
      onApplied?.(next)
    }
  })
}

/** What can be typed in a scene; its pictures and counts change by themselves while generating */
function sceneTexts(scenes: Scene[]): string {
  return scenes.map((s) => `${s.name}\n${s.prompt}\n${s.negativePrompt}`).join('\n\n')
}

function followScenes(): RemoteFollower {
  let scenes: Scene[] = []
  let texts = ''
  const currentTexts = (): string => {
    const now = useScenesStore.getState().scenes
    if (now !== scenes) {
      scenes = now
      texts = sceneTexts(now)
    }
    return texts
  }
  return followRemote({
    // The scene screen reads everything when it is opened
    ready: () => useScenesStore.getState().presets.length > 0,
    local: () => [currentTexts()],
    subscribe: useScenesStore.subscribe,
    read: refreshScenePresets,
    apply: () => void useScenesStore.getState().load()
  })
}

export function bindDeviceSync(): () => void {
  const followers: Record<Exclude<DataScope, 'prompt'>, RemoteFollower> = {
    chars: followCards('chars:list', useCharactersStore),
    frags: followCards('frags:list', useFragmentsStore, (items) =>
      useFragmentsStore.setState({ referenceOrder: items.map((f) => f.id) })
    ),
    vibes: followCards('vibes:list', useVibesStore),
    crefs: followCards('crefs:list', useCharRefsStore),
    casts: followCasts(),
    scenes: followScenes()
  }
  const offChanged = window.nais.on('data:changed', ({ scope }) => {
    // In the background nothing is shown; coming back asks for everything ('events:missed')
    if (scope !== 'prompt' && document.visibilityState !== 'hidden') followers[scope].follow()
  })
  const offMissed = window.nais.on('events:missed', () => {
    for (const scope of ['chars', 'frags', 'crefs', 'casts'] as const) followers[scope].follow(true)
    // Vibes already shown and the open scenes are read again by their own stores
    if (useVibesStore.getState().items.length === 0) followers.vibes.follow(true)
    if (useScenesStore.getState().presets.length > 0) {
      void refreshScenePresets().catch(() => undefined)
    }
  })
  return () => {
    offChanged()
    offMissed()
    for (const follower of Object.values(followers)) follower.stop()
  }
}
