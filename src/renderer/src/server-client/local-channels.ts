import type { MessageId } from '@shared/i18n'
import type { IpcInvokeMap } from '@shared/types'
import { imageUrl } from '../lib/constants'
import { t } from '../lib/i18n'
import { toast } from '../stores/toast-store'

// Channels the desktop main process answers with native APIs (clipboard, OS notifications) that
// the server cannot reach: the web client answers them in the page with the browser's own APIs.
//
//   images:copy   /media → PNG blob → navigator.clipboard.write (secure context only)
//   notify:done   Web Notification, when this page is not the one in front
//
// Notification permission may only be asked from the user's own action, so it is asked when the
// user turns on the completion notification setting (settings:set alert_native = '1'); see
// beforeInvoke.

type InvokeChannel = keyof IpcInvokeMap

/** Handlers keyed by channel; a handler's answer has the same shape as the main process's. */
export type LocalChannelTable = Partial<{
  [C in InvokeChannel]: (
    request: IpcInvokeMap[C]['req']
  ) => IpcInvokeMap[C]['res'] | Promise<IpcInvokeMap[C]['res']>
}>

interface ClipboardLike {
  write(items: ClipboardItem[]): Promise<void>
}

type ClipboardItemConstructor = new (
  items: Record<string, string | Blob | PromiseLike<string | Blob>>
) => ClipboardItem

interface NotificationLike {
  onclick: ((this: Notification, event: Event) => unknown) | null
  close(): void
}

export interface NotificationConstructorLike {
  readonly permission: NotificationPermission
  requestPermission(): Promise<NotificationPermission>
  new (title: string, options?: NotificationOptions): NotificationLike
}

interface FocusTarget {
  readonly visibilityState: DocumentVisibilityState
  hasFocus(): boolean
}

export interface LocalChannelEnv {
  fetch: typeof fetch
  /** window.isSecureContext — the clipboard and notifications need HTTPS (or localhost) */
  isSecureContext: boolean
  clipboard?: ClipboardLike
  ClipboardItem?: ClipboardItemConstructor
  Notification?: NotificationConstructorLike
  document: FocusTarget
  /** Brings this tab to the front when its notification is clicked */
  focusWindow: () => void
  /** Re-encodes a non-PNG image (webp, a thumbnail) as PNG; the clipboard takes PNG only */
  toPng: (blob: Blob) => Promise<Blob>
  /** Shows a translated message (the app's toast) */
  notify: (message: string, type: 'error' | 'info') => void
  translate: (id: MessageId, ...args: (string | number)[]) => string
}

/** Thrown for an image the server no longer has; reported like the desktop app (silently). */
class MissingImageError extends Error {}

async function fetchPng(env: LocalChannelEnv, filePath: string): Promise<Blob> {
  const response = await env.fetch(imageUrl(filePath))
  if (!response.ok) throw new MissingImageError(`${response.status}`)
  const blob = await response.blob()
  return blob.type === 'image/png' ? blob : env.toPng(blob)
}

/** 'NotAllowedError' is the browser refusing clipboard access (permission or focus) */
function isPermissionError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'NotAllowedError'
  )
}

export function createLocalChannels(env: LocalChannelEnv): {
  channels: LocalChannelTable
  beforeInvoke: (channel: string, request: unknown) => void
} {
  const tr = env.translate

  function copyImage({ filePath }: { filePath: string }): Promise<{ copied: boolean }> {
    const clipboard = env.clipboard
    const Item = env.ClipboardItem
    if (!env.isSecureContext || !clipboard || typeof clipboard.write !== 'function' || !Item) {
      env.notify(tr('ui.serverClipboardUnavailable'), 'error')
      return Promise.resolve({ copied: false })
    }
    // The write starts now, inside the click that asked for it (Safari requires that); the image
    // arrives later as the promised item content
    const png = fetchPng(env, filePath)
    png.catch(() => {}) // observed below through clipboard.write
    let write: Promise<void>
    try {
      write = clipboard.write([new Item({ 'image/png': png })])
    } catch (error) {
      write = Promise.reject(error)
    }
    return write.then(
      () => ({ copied: true }),
      async (error: unknown) => {
        // A missing image fails the item, and then the write; the desktop app is silent there too
        const missing = await png.then(
          () => false,
          (reason: unknown) => reason instanceof MissingImageError
        )
        if (!missing) {
          if (isPermissionError(error)) {
            env.notify(tr('ui.serverClipboardPermissionDenied'), 'error')
          } else {
            const reason = error instanceof Error ? error.message : String(error)
            env.notify(tr('ui.serverClipboardCopyFailed', reason), 'error')
          }
        }
        return { copied: false }
      }
    )
  }

  function notifyDone({ done, failed, stopped }: IpcInvokeMap['notify:done']['req']): void {
    const Notice = env.Notification
    if (!Notice || Notice.permission !== 'granted') return
    // The desktop app skips the notification while its window is focused
    if (env.document.visibilityState === 'visible' && env.document.hasFocus()) return
    const counts =
      failed > 0
        ? tr('ui.valueImagesDoneValueFailed', done, failed)
        : tr('ui.valueImagesDone', done)
    const body = stopped ? `${counts}\n${stopped}` : counts
    const title = stopped ? tr('ui.nais3GenerationStopped') : tr('ui.nais3GenerationComplete')
    try {
      // silent: the app's completion sound setting plays its own chime
      const notice = new Notice(title, { body, silent: true, tag: 'nais3-queue-done' })
      notice.onclick = () => {
        env.focusWindow()
        notice.close()
      }
    } catch {
      // Android Chrome allows page notifications only through a service worker; nothing to show
    }
  }

  /** Asks for notification permission while the user turns the setting on (a user action). */
  function beforeInvoke(channel: string, request: unknown): void {
    if (channel !== 'settings:set') return
    const { key, value } = (request ?? {}) as { key?: unknown; value?: unknown }
    if (key !== 'alert_native' || value !== '1') return
    const Notice = env.Notification
    if (!Notice || !env.isSecureContext) {
      env.notify(tr('ui.serverNotificationUnsupported'), 'info')
      return
    }
    if (Notice.permission === 'denied') {
      env.notify(tr('ui.serverNotificationBlocked'), 'info')
      return
    }
    if (Notice.permission === 'default') {
      void Notice.requestPermission()
        .then((permission) => {
          if (permission === 'denied') env.notify(tr('ui.serverNotificationBlocked'), 'info')
        })
        .catch(() => {})
    }
  }

  return {
    channels: {
      'images:copy': copyImage,
      'notify:done': notifyDone
    },
    beforeInvoke
  }
}

/** Draws an image into a canvas and reads it back as PNG. */
export async function canvasToPng(blob: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('canvas 2d context is not available')
    context.drawImage(bitmap, 0, 0)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (png) => (png ? resolve(png) : reject(new Error('canvas could not encode PNG'))),
        'image/png'
      )
    )
  } finally {
    bitmap.close()
  }
}

/** The page's own browser APIs. */
export function browserLocalChannels(): ReturnType<typeof createLocalChannels> {
  const Notice = (globalThis as { Notification?: NotificationConstructorLike }).Notification
  return createLocalChannels({
    fetch: (input, init) => fetch(input, init),
    isSecureContext: window.isSecureContext,
    clipboard: navigator.clipboard,
    ClipboardItem: (globalThis as { ClipboardItem?: ClipboardItemConstructor }).ClipboardItem,
    Notification: Notice,
    document,
    focusWindow: () => window.focus(),
    toPng: canvasToPng,
    notify: (message, type) => toast(message, type),
    translate: t
  })
}
