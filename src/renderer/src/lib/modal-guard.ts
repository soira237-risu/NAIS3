/**
 * App modals carry this attribute (DialogContent and the lightbox set it).
 * Popovers also render role="dialog", so keyboard guards look for this marker instead
 * of the role. The value names the modal so a guard can let its own dialog through.
 */
const MODAL_ATTR = 'data-app-modal'

/** Value of MODAL_ATTR on the generation parameters dialog. */
export const PARAMS_MODAL = 'params'

/** Value of MODAL_ATTR on the image lightbox. */
export const LIGHTBOX_MODAL = 'lightbox'

/** True when an app modal is open, ignoring modals whose MODAL_ATTR value is in `except`. */
export function hasOpenModal(except: readonly string[] = []): boolean {
  if (typeof document === 'undefined') return false
  for (const el of document.querySelectorAll(`[${MODAL_ATTR}]`)) {
    if (el.getAttribute('data-state') === 'closed') continue
    if (!except.includes(el.getAttribute(MODAL_ATTR) ?? '')) return true
  }
  return false
}

/**
 * True when a key event goes to a text field (input, textarea or contenteditable), so a
 * shortcut should leave the key to it. Compares tag names, so checkboxes and readOnly inputs
 * count too (unlike compact.ts isTextEntry, which asks whether a soft keyboard opens).
 * With `select`, a focused <select> keeps its keys as well (arrow keys pick options).
 */
export function isEditableTarget(
  target: EventTarget | null,
  { select = false }: { select?: boolean } = {}
): target is HTMLElement {
  const el = target as HTMLElement | null
  if (select && el?.tagName === 'SELECT') return true
  return el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || !!el?.isContentEditable
}
