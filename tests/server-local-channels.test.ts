import { describe, expect, it, vi } from 'vitest'
import type { MessageId } from '@shared/i18n'
import {
  createLocalChannels,
  type LocalChannelEnv,
  type NotificationConstructorLike
} from '../src/renderer/src/server-client/local-channels'
import { createServerApi } from '../src/renderer/src/server-client/server-api'

// The channels the web client answers in the page (images:copy, notify:done) with fake browser
// APIs. The browser run (docs tools) checks the same code against real Chrome.

class FakeClipboardItem {
  constructor(readonly items: Record<string, unknown>) {}
}

interface Harness {
  env: LocalChannelEnv
  notices: { message: string; type: string }[]
  written: FakeClipboardItem[][]
  fetched: string[]
  converted: Blob[]
}

function harness(
  overrides: Partial<LocalChannelEnv> = {},
  images: Record<string, Blob> = {}
): Harness {
  const notices: Harness['notices'] = []
  const written: Harness['written'] = []
  const fetched: string[] = []
  const converted: Blob[] = []
  const env: LocalChannelEnv = {
    fetch: (async (url: string) => {
      fetched.push(url)
      const path = new URL(url, 'http://x/').searchParams.get('path') ?? ''
      const image = images[path]
      return image ? new Response(image, { status: 200 }) : new Response('gone', { status: 410 })
    }) as unknown as typeof fetch,
    isSecureContext: true,
    clipboard: {
      write: async (items) => {
        written.push(items as unknown as FakeClipboardItem[])
        // The browser resolves the promised item content before it writes
        for (const item of items as unknown as FakeClipboardItem[]) {
          for (const value of Object.values(item.items)) await value
        }
      }
    },
    ClipboardItem: FakeClipboardItem as unknown as LocalChannelEnv['ClipboardItem'],
    document: { visibilityState: 'hidden', hasFocus: () => false },
    focusWindow: vi.fn(),
    toPng: async (blob) => {
      converted.push(blob)
      return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })
    },
    notify: (message, type) => notices.push({ message, type }),
    translate: (id: MessageId, ...args) => (args.length ? `${id}(${args.join(',')})` : id),
    ...overrides
  }
  return { env, notices, written, fetched, converted }
}

const png = (): Blob =>
  new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], { type: 'image/png' })
const webp = (): Blob =>
  new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: 'image/webp' })

async function clipboardPng(item: FakeClipboardItem): Promise<Blob> {
  expect(Object.keys(item.items)).toEqual(['image/png'])
  return (await item.items['image/png']) as Blob
}

describe('web client local channel: images:copy', () => {
  it('copies a PNG from /media unchanged', async () => {
    const h = harness({}, { 'C:/out/a.png': png() })
    const { channels } = createLocalChannels(h.env)
    await expect(channels['images:copy']!({ filePath: 'C:/out/a.png' })).resolves.toEqual({
      copied: true
    })
    expect(h.fetched).toHaveLength(1)
    expect(new URL(h.fetched[0], 'http://x/').searchParams.get('path')).toBe('C:/out/a.png')
    const blob = await clipboardPng(h.written[0][0])
    expect(blob.type).toBe('image/png')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])
    )
    expect(h.converted).toHaveLength(0)
    expect(h.notices).toEqual([])
  })

  it('re-encodes other formats as PNG, since the clipboard takes PNG only', async () => {
    const h = harness({}, { 'C:/out/b.webp': webp() })
    const { channels } = createLocalChannels(h.env)
    await expect(channels['images:copy']!({ filePath: 'C:/out/b.webp' })).resolves.toEqual({
      copied: true
    })
    expect(h.converted.map((blob) => blob.type)).toEqual(['image/webp'])
    expect((await clipboardPng(h.written[0][0])).type).toBe('image/png')
  })

  it('starts the clipboard write in the same turn as the click', () => {
    const h = harness({}, { 'C:/out/a.png': png() })
    const { channels } = createLocalChannels(h.env)
    void channels['images:copy']!({ filePath: 'C:/out/a.png' })
    // Nothing awaited yet: Safari accepts the write only inside the user gesture
    expect(h.written).toHaveLength(1)
  })

  it('answers { copied: false } with a translated error outside a secure context', async () => {
    const h = harness({ isSecureContext: false }, { 'C:/out/a.png': png() })
    const { channels } = createLocalChannels(h.env)
    await expect(channels['images:copy']!({ filePath: 'C:/out/a.png' })).resolves.toEqual({
      copied: false
    })
    expect(h.written).toHaveLength(0)
    expect(h.notices).toEqual([{ message: 'ui.serverClipboardUnavailable', type: 'error' }])
  })

  it('answers { copied: false } when the browser has no clipboard API', async () => {
    const h = harness({ clipboard: undefined })
    const { channels } = createLocalChannels(h.env)
    await expect(channels['images:copy']!({ filePath: 'x' })).resolves.toEqual({ copied: false })
    expect(h.notices).toEqual([{ message: 'ui.serverClipboardUnavailable', type: 'error' }])
  })

  it('reports a refused permission with its own message', async () => {
    const denied = Object.assign(new Error('Write permission denied.'), { name: 'NotAllowedError' })
    const h = harness(
      {
        clipboard: {
          write: async () => {
            throw denied
          }
        }
      },
      { 'C:/out/a.png': png() }
    )
    const { channels } = createLocalChannels(h.env)
    await expect(channels['images:copy']!({ filePath: 'C:/out/a.png' })).resolves.toEqual({
      copied: false
    })
    expect(h.notices).toEqual([{ message: 'ui.serverClipboardPermissionDenied', type: 'error' }])
  })

  it('reports other clipboard failures with the reason', async () => {
    const h = harness(
      {
        toPng: async () => {
          throw new Error('decode failed')
        }
      },
      { 'C:/out/b.webp': webp() }
    )
    const { channels } = createLocalChannels(h.env)
    await expect(channels['images:copy']!({ filePath: 'C:/out/b.webp' })).resolves.toEqual({
      copied: false
    })
    expect(h.notices).toEqual([
      { message: 'ui.serverClipboardCopyFailed(decode failed)', type: 'error' }
    ])
  })

  it('stays silent for an image the server no longer has, like the desktop app', async () => {
    const h = harness()
    const { channels } = createLocalChannels(h.env)
    await expect(channels['images:copy']!({ filePath: 'C:/out/gone.png' })).resolves.toEqual({
      copied: false
    })
    expect(h.notices).toEqual([])
  })
})

function fakeNotification(permission: NotificationPermission): {
  Notice: NotificationConstructorLike
  shown: {
    title: string
    options?: NotificationOptions
    instance: { onclick: unknown; close: () => void }
  }[]
  requested: number
  grantOnRequest: NotificationPermission
} {
  const state = {
    shown: [] as {
      title: string
      options?: NotificationOptions
      instance: { onclick: unknown; close: () => void }
    }[],
    requested: 0,
    grantOnRequest: 'granted' as NotificationPermission
  }
  class Notice {
    static permission = permission
    static async requestPermission(): Promise<NotificationPermission> {
      state.requested++
      Notice.permission = state.grantOnRequest
      return state.grantOnRequest
    }
    onclick: unknown = null
    close = vi.fn()
    constructor(title: string, options?: NotificationOptions) {
      state.shown.push({ title, options, instance: this })
    }
  }
  return {
    Notice: Notice as unknown as NotificationConstructorLike,
    get shown() {
      return state.shown
    },
    get requested() {
      return state.requested
    },
    get grantOnRequest() {
      return state.grantOnRequest
    },
    set grantOnRequest(value) {
      state.grantOnRequest = value
    }
  }
}

describe('web client local channel: notify:done', () => {
  it('shows the same title and body as the desktop notification when the page is not in front', () => {
    const fake = fakeNotification('granted')
    const h = harness({ Notification: fake.Notice })
    const { channels } = createLocalChannels(h.env)
    channels['notify:done']!({ done: 3, failed: 0 })
    channels['notify:done']!({ done: 2, failed: 1, stopped: 'Anlas guard' })
    expect(fake.shown.map(({ title, options }) => [title, options?.body, options?.silent])).toEqual(
      [
        ['ui.nais3GenerationComplete', 'ui.valueImagesDone(3)', true],
        ['ui.nais3GenerationStopped', 'ui.valueImagesDoneValueFailed(2,1)\nAnlas guard', true]
      ]
    )
    const click = fake.shown[0].instance.onclick as () => void
    click()
    expect(h.env.focusWindow).toHaveBeenCalledTimes(1)
    expect(fake.shown[0].instance.close).toHaveBeenCalledTimes(1)
  })

  it('skips the notification while the page is visible and focused', () => {
    const fake = fakeNotification('granted')
    const h = harness({
      Notification: fake.Notice,
      document: { visibilityState: 'visible', hasFocus: () => true }
    })
    createLocalChannels(h.env).channels['notify:done']!({ done: 1, failed: 0 })
    expect(fake.shown).toHaveLength(0)
  })

  it('does nothing without permission, and never asks for it from here', () => {
    for (const permission of ['default', 'denied'] as const) {
      const fake = fakeNotification(permission)
      const h = harness({ Notification: fake.Notice })
      createLocalChannels(h.env).channels['notify:done']!({ done: 1, failed: 0 })
      expect(fake.shown).toHaveLength(0)
      expect(fake.requested).toBe(0)
      expect(h.notices).toEqual([])
    }
  })

  it('does not throw where pages cannot construct notifications (Android Chrome)', () => {
    class Refusing {
      static permission: NotificationPermission = 'granted'
      static requestPermission = async (): Promise<NotificationPermission> => 'granted'
      constructor() {
        throw new TypeError("Failed to construct 'Notification': Illegal constructor.")
      }
    }
    const h = harness({ Notification: Refusing as unknown as NotificationConstructorLike })
    expect(() =>
      createLocalChannels(h.env).channels['notify:done']!({ done: 1, failed: 0 })
    ).not.toThrow()
  })
})

describe('web client: notification permission is asked when the setting is turned on', () => {
  it('asks once the user turns alert_native on, and only then', async () => {
    const fake = fakeNotification('default')
    const h = harness({ Notification: fake.Notice })
    const { beforeInvoke } = createLocalChannels(h.env)
    beforeInvoke('settings:set', { key: 'alert_sound', value: '1' })
    beforeInvoke('settings:set', { key: 'alert_native', value: '0' })
    beforeInvoke('settings:get', { key: 'alert_native' })
    expect(fake.requested).toBe(0)
    beforeInvoke('settings:set', { key: 'alert_native', value: '1' })
    expect(fake.requested).toBe(1)
    await Promise.resolve()
    expect(h.notices).toEqual([])
  })

  it('tells the user when the browser refuses or blocks notifications', async () => {
    const asked = fakeNotification('default')
    asked.grantOnRequest = 'denied'
    const first = harness({ Notification: asked.Notice })
    createLocalChannels(first.env).beforeInvoke('settings:set', { key: 'alert_native', value: '1' })
    await vi.waitFor(() =>
      expect(first.notices).toEqual([{ message: 'ui.serverNotificationBlocked', type: 'info' }])
    )

    const blocked = fakeNotification('denied')
    const second = harness({ Notification: blocked.Notice })
    createLocalChannels(second.env).beforeInvoke('settings:set', {
      key: 'alert_native',
      value: '1'
    })
    expect(blocked.requested).toBe(0)
    expect(second.notices).toEqual([{ message: 'ui.serverNotificationBlocked', type: 'info' }])

    const none = harness({ Notification: undefined })
    createLocalChannels(none.env).beforeInvoke('settings:set', { key: 'alert_native', value: '1' })
    expect(none.notices).toEqual([{ message: 'ui.serverNotificationUnsupported', type: 'info' }])
  })
})

describe('web client: local channels in window.nais', () => {
  class Source {
    readyState = 0
    addEventListener(): void {
      // no server events in this test
    }
    close(): void {
      // nothing to close
    }
  }

  it('answers local channels in the page and runs beforeInvoke right before a server call', async () => {
    const order: string[] = []
    const fetchImpl = vi.fn(async (url: string) => {
      order.push(`fetch ${url}`)
      return new Response(JSON.stringify({ result: undefined }), { status: 200 })
    })
    const api = createServerApi({
      fetch: fetchImpl as unknown as typeof fetch,
      createEventSource: () => new Source(),
      clientId: 'c1',
      localChannels: { 'images:copy': async () => ({ copied: true }) },
      beforeInvoke: (channel) => order.push(`before ${channel}`)
    })
    await expect(api.invoke('images:copy', { filePath: 'x' })).resolves.toEqual({ copied: true })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(order).toEqual([])

    const pending = api.invoke('settings:set', { key: 'alert_native', value: '1' })
    // Synchronously, before the first await (still inside the click), and before the request
    expect(order[0]).toBe('before settings:set')
    await pending
    expect(order).toEqual(['before settings:set', 'fetch /api/invoke/settings%3Aset'])
  })
})
