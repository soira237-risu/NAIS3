// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NaisApi } from '../src/preload/index'
import { QueuePanel } from '../src/renderer/src/components/queue-panel'
import { QueueStrip } from '../src/renderer/src/components/queue-strip'
import { useGenerationStore } from '../src/renderer/src/stores/generation-store'
import { useQueuePanelStore } from '../src/renderer/src/stores/queue-panel-store'
import type { QueueItemDetail, QueueItemSummary, QueueStatus } from '../src/shared/types'

let invoke: ReturnType<typeof vi.fn>
let details: QueueItemDetail[]
let host: HTMLElement
let root: Root

const item = (
  id: string,
  state: QueueItemSummary['state'],
  patch: Partial<QueueItemSummary> = {}
): QueueItemSummary => ({ id, state, request: {}, ...patch })
const detail = (id: string, patch: Partial<QueueItemDetail> = {}): QueueItemDetail => ({
  id,
  prompt: `prompt ${id}`,
  model: 'nai-diffusion-4-5-full',
  width: 832,
  height: 1216,
  ...patch
})

const setQueue = (items: QueueItemSummary[], hold?: QueueStatus['hold']): Promise<void> =>
  act(async () => {
    useGenerationStore.setState({ queue: { items, running: false, delayMs: 0, hold } })
  })
const render = (...children: React.ReactNode[]): Promise<void> =>
  act(async () => root.render(h('div', null, ...children)))
const buttons = (): HTMLButtonElement[] => [...document.querySelectorAll('button')]
const button = (label: string): HTMLButtonElement => {
  const found = buttons().find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent)?.trim() === label
  )
  if (!found) throw new Error(`no button "${label}" in: ${buttons().map((b) => b.textContent)}`)
  return found
}
const click = (el: HTMLElement): Promise<void> => act(async () => el.click())
const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-queue-item]')]
const strip = (): HTMLElement | null => document.querySelector('[data-queue-strip]')
const calls = (channel: string): unknown[] =>
  invoke.mock.calls.filter(([name]) => name === channel).map(([, request]) => request)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {}
  }))
  // Nothing is laid out here, so the list draws its first rows without asking for positions
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
  )
  details = []
  invoke = vi.fn(async (channel: string) =>
    channel === 'queue:details' ? { items: details } : undefined
  )
  window.nais = { runtime: 'server', invoke, on: () => () => {} } as unknown as NaisApi
  useQueuePanelStore.setState({ open: false, details: new Map() })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useGenerationStore.setState({ queue: null })
  vi.unstubAllGlobals()
})

describe('queue strip', () => {
  it('stays away for a single image, so the prompt field keeps its height', async () => {
    await setQueue([item('a', 'generating')])
    await render(h(QueueStrip))
    expect(strip()).toBeNull()
    await setQueue([item('a', 'generating'), item('b', 'pending'), item('c', 'pending')])
    expect(strip()?.textContent).toContain('생성 중 1 · 대기 2')
  })

  it('resumes held images', async () => {
    await setQueue([item('a', 'done'), item('b', 'held'), item('c', 'held')], { cause: 'restart' })
    await render(h(QueueStrip, { attentionOnly: true }))
    expect(strip()?.textContent).toContain('보류 2')
    await click(button('이어서 하기'))
    expect(calls('queue:resume')).toHaveLength(1)
  })

  it('retries only the failures that can be retried', async () => {
    await setQueue([
      item('a', 'failed', { retryable: true }),
      item('b', 'failed'),
      item('c', 'done'),
      item('d', 'failed', { retryable: true })
    ])
    await render(h(QueueStrip))
    await click(button('실패한 2장 다시'))
    expect(calls('queue:retry')).toEqual([{ ids: ['a', 'd'] }])
  })

  it('shows on the result tab only when there is something to decide', async () => {
    await setQueue([item('a', 'generating'), item('b', 'pending')])
    await render(h(QueueStrip, { attentionOnly: true }))
    expect(strip()).toBeNull()
  })
})

describe('queue window', () => {
  const open = async (): Promise<void> => {
    await render(h(QueueStrip), h(QueuePanel))
    await click(strip()!.querySelector('button')!)
  }

  it('lists what is left in sending order, without finished images', async () => {
    details = [
      detail('f', { sceneName: 'Balcony' }),
      detail('g'),
      detail('p1', { sceneName: 'Garden' }),
      detail('p2'),
      detail('h')
    ]
    await setQueue(
      [
        item('d', 'done'),
        item('f', 'failed', { error: 'cut off' }),
        item('g', 'generating'),
        item('h', 'held'),
        item('p1', 'pending'),
        item('p2', 'pending'),
        item('c', 'cancelled')
      ],
      { cause: 'halt', reason: 'no Anlas' }
    )
    await open()
    expect(rows().map((row) => row.dataset.queueItem)).toEqual([
      'generating',
      'pending',
      'pending',
      'held',
      'failed'
    ])
    expect(rows().map((row) => row.querySelector('p')!.textContent)).toEqual([
      'prompt g',
      'prompt p1',
      'prompt p2',
      'prompt h',
      'prompt f'
    ])
    expect(rows()[1].textContent).toContain('Garden · 832×1216 · V4.5 Full')
    expect(rows()[4].textContent).toContain('cut off 예약은 씬으로 되돌렸습니다.')
    expect(rows()[4].querySelector('button')).toBeNull()
    expect(document.body.textContent).toContain('대기열이 멈췄습니다: no Anlas')
  })

  it('cancels one image, or everything that is not finished', async () => {
    details = [detail('g'), detail('p'), detail('h')]
    await setQueue(
      [item('g', 'generating'), item('p', 'pending'), item('h', 'held'), item('f', 'failed')],
      { cause: 'restart' }
    )
    await open()
    await click(rows()[1].querySelector('button')!)
    expect(calls('queue:cancel')).toEqual([{ ids: ['p'] }])
    await click(button('모두 취소 (3)'))
    expect(calls('queue:cancel')[1]).toEqual({ ids: ['g', 'p', 'h'] })
    await click(button('실패 지우기'))
    expect(calls('queue:dismiss')).toEqual([{ ids: ['f'] }])
  })

  it('does not put the focus on a cancel button', async () => {
    details = [detail('g'), detail('p')]
    await setQueue([item('g', 'generating'), item('p', 'pending')])
    await open()
    expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'))
  })

  it('stays open when the queue empties, and reads the details of images added meanwhile', async () => {
    details = [detail('a')]
    await setQueue([item('a', 'held')], { cause: 'restart' })
    await open()
    expect(calls('queue:details')).toHaveLength(1)
    await setQueue([item('a', 'done')])
    expect(strip()).toBeNull()
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      '대기열이 비어 있습니다.'
    )
    expect(calls('queue:details')).toHaveLength(1)

    details = [detail('b')]
    await setQueue([item('a', 'done'), item('b', 'pending')])
    expect(calls('queue:details')).toHaveLength(2)
    expect(rows()[0].textContent).toContain('prompt b')
  })

  it('tells the user when the server does not answer', async () => {
    const { useToastStore } = await import('../src/renderer/src/stores/toast-store')
    await setQueue([item('a', 'held')], { cause: 'restart' })
    await render(h(QueueStrip))
    invoke.mockRejectedValue(new Error('unreachable'))
    await click(button('이어서 하기'))
    expect(JSON.stringify(useToastStore.getState())).toContain('unreachable')
  })
})
