import type { DataScope } from '../../shared/data-changes'

// Which kept data a finished invoke changed, so the other open pages can be told to read it again
// (shared/data-changes.ts). An invoke that only might have changed something counts: reading once
// too often is harmless, a page that keeps an old copy is not.

const SETTINGS: Record<string, DataScope> = {
  main_params: 'prompt',
  prompt_preset_active: 'prompt',
  prompt_split_enabled: 'prompt',
  scene_casts: 'casts'
}

const NAMESPACES: Record<string, DataScope> = {
  promptPresets: 'prompt',
  chars: 'chars',
  frags: 'frags',
  vibes: 'vibes',
  crefs: 'crefs',
  scenes: 'scenes',
  scenePresets: 'scenes'
}

/** Invokes of those namespaces that change nothing a page keeps */
const READ_ONLY = new Set([
  'list',
  'get',
  'image',
  'images',
  'reservedTotal',
  'openFolder',
  'exportTxt',
  'exportAll',
  'exportJson',
  'exportZip',
  'bulkExportZip',
  'resetSequential',
  // Tells every page itself ('scenes:reservationsChanged')
  'enqueueReserved'
])

export function changedScope(channel: string, request: unknown): DataScope | null {
  if (channel === 'settings:set') {
    const key = (request as { key?: unknown } | null | undefined)?.key
    return typeof key === 'string' && Object.hasOwn(SETTINGS, key) ? SETTINGS[key] : null
  }
  const [namespace, action] = channel.split(':')
  if (!Object.hasOwn(NAMESPACES, namespace) || READ_ONLY.has(action)) return null
  return NAMESPACES[namespace]
}
