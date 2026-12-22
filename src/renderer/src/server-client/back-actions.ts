import { flushSync } from 'react-dom'
import { hasActiveSearchFilter } from '@shared/search-query'
import { isCompactViewport, isTabletViewport } from '../lib/compact'
import { tabletTab } from '../lib/mobile-tabs'
import { useCharactersStore } from '../stores/characters-store'
import { useFragmentsStore } from '../stores/fragments-store'
import { useLayoutStore } from '../stores/layout-store'
import { useLibraryStore } from '../stores/library-store'
import { useCharRefsStore, useVibesStore } from '../stores/refs-store'
import { useScenesStore } from '../stores/scenes-store'
import { useSidePageStore } from '../stores/side-page-store'

// What the browser's back button does inside the app (back-guard.ts delivers the presses). One press
// undoes one step, innermost first: whatever is open on top, then the screen underneath, then the tab.
// Unlike lib/nav-history (mouse back/forward) this is not a visit history: it always walks up toward
// the prompt tab, so repeated presses end at the point where the app can be left.

// Everything that covers the screen and closes on Escape in the desktop app: Radix dialogs, popovers,
// context menus and selects, and the image viewer (Lightbox, a plain portal on <body>)
const COVERING_LAYERS = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  'body > div.fixed.inset-0.z-50'
].join(',')

// Small things inside a prompt editor that take Escape only while the editor has focus
const EDITOR_POPUPS = '[data-prompt-suggestions="active"], [data-prompt-find]'

// The server restart overlay (restart-overlay.tsx): the app underneath is not usable
const RESTART_OVERLAY = '#nais-restart-title'

/** Sends the Escape key the desktop app closes things with, and applies what it changed right away */
function pressEscape(): void {
  const active = document.activeElement
  const target = active instanceof HTMLElement && active.isConnected ? active : document.body
  flushSync(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
        composed: true
      })
    )
  })
}

/** The list overlays of the prompt panel (characters, fragments, vibes, character references) */
function closePromptOverlay(): boolean {
  for (const store of [useCharactersStore, useFragmentsStore, useVibesStore, useCharRefsStore]) {
    const state = store.getState()
    if (!state.overlayOpen) continue
    state.setOverlayOpen(false)
    return true
  }
  return false
}

function leaveScene(): boolean {
  const scenes = useScenesStore.getState()
  if (scenes.selectedId != null) scenes.select(null)
  else if (scenes.editMode) scenes.setEditMode(false)
  else return false
  return true
}

/** Same order as Escape in the library: the search filter first, then out of the stack */
function leaveLibrary(): boolean {
  const library = useLibraryStore.getState()
  if (library.editMode) library.setEditMode(false)
  else if (hasActiveSearchFilter(library.filter)) library.setFilter({})
  else if (library.currentStack) library.openStack(null)
  else return false
  return true
}

/**
 * Goes back one step. Returns false when nothing is left to go back from — the prompt tab (on a
 * tablet: the result tab, on a wide screen: the main page) with nothing open, or a screen that covers the app (onboarding, restart).
 */
export function goBackInApp(): boolean {
  if (document.querySelector(RESTART_OVERLAY)) return false
  if (document.querySelector(COVERING_LAYERS)) {
    pressEscape()
    return true
  }
  if (document.querySelector(EDITOR_POPUPS)) {
    pressEscape()
    if (!document.querySelector(EDITOR_POPUPS)) return true
  }

  const layout = useLayoutStore.getState()
  if (layout.onboardingOpen) return false

  const sidePage = useSidePageStore.getState()
  if (sidePage.page) {
    sidePage.close()
    return true
  }

  const compact = isCompactViewport()
  // A tablet keeps the prompt panel next to the tabs, so its first tab is the result
  const tablet = isTabletViewport()
  const home = tablet ? 'result' : 'prompt'
  const tab = tablet ? tabletTab(layout.mobileTab) : layout.mobileTab
  const promptPanelShown = tablet || (compact ? tab === 'prompt' : layout.leftOpen)
  if (promptPanelShown && closePromptOverlay()) return true

  // Scene, library and director fill the centre of a wide screen and the "more" tab of a phone
  const modeShown = layout.centerMode !== 'main' && (!compact || tab === 'more')
  if (modeShown) {
    if (layout.centerMode === 'scene' && leaveScene()) return true
    if (layout.centerMode === 'library' && leaveLibrary()) return true
    layout.setCenterMode('main')
    return true
  }

  if (compact && tab !== home) {
    layout.setMobileTab(home)
    return true
  }
  return false
}
